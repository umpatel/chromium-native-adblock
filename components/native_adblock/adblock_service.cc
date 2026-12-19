// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "components/native_adblock/adblock_service.h"

#include <algorithm>
#include <array>
#include <utility>

#include "base/command_line.h"
#include "base/files/file_util.h"
#include "base/files/important_file_writer.h"
#include "base/functional/bind.h"
#include "base/memory/self_deleting.h"
#include "base/strings/string_util.h"
#include "base/task/thread_pool.h"
#include "components/native_adblock/features.h"
#include "components/native_adblock/request_utils.h"
#include "components/prefs/pref_registry_simple.h"
#include "components/prefs/pref_service.h"
#include "content/public/browser/browser_context.h"
#include "content/public/browser/document_service.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/service_process_host.h"
#include "content/public/browser/storage_partition.h"
#include "mojo/public/cpp/bindings/callback_helpers.h"
#include "net/base/registry_controlled_domains/registry_controlled_domain.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "net/url_request/redirect_info.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/simple_url_loader.h"
#include "third_party/blink/public/mojom/loader/resource_load_info.mojom-shared.h"

namespace native_adblock {
namespace {

const void* const kServiceKey = &kServiceKey;
constexpr std::array kLists = {
    "https://easylist.to/easylist/easylist.txt",
    "https://easylist.to/easylist/easyprivacy.txt",
};

std::string ReadRules(const base::FilePath& path) {
  std::string rules;
  if (!base::ReadFileToStringWithMaxSize(path, &rules, kMaxRulesSize)) {
    return {};
  }
  return rules;
}

class RulesetProvider final
    : public content::DocumentService<mojom::RulesetProvider> {
 public:
  RulesetProvider(content::RenderFrameHost& frame,
                  PrefService* prefs,
                  mojo::PendingReceiver<mojom::RulesetProvider> receiver,
                  base::SelfDeletingPassKey key)
      : DocumentService(frame, std::move(receiver), key),
        service_(AdblockService::Get(frame.GetBrowserContext(), prefs)
                     ->GetWeakPtr()) {}

  void GetConfiguration(GetConfigurationCallback callback) override {
    bool enabled =
        service_ &&
        (render_frame_host().GetLastCommittedURL().SchemeIsHTTPOrHTTPS() ||
         origin().GetURL().SchemeIsHTTPOrHTTPS()) &&
        service_->IsEnabledFor(GetTopLevelSite(render_frame_host()));
    std::move(callback).Run(
        enabled,
        enabled ? service_->GetSnapshot() : base::ReadOnlySharedMemoryRegion(),
        service_ ? service_->generation() : 0);
  }

 private:
  ~RulesetProvider() override = default;

  base::WeakPtr<AdblockService> service_;
};

}  // namespace

void AdblockService::RegisterProfilePrefs(PrefRegistrySimple* registry) {
  registry->RegisterBooleanPref(kEnabledPref, true);
  registry->RegisterListPref(kAllowedSitesPref);
}

AdblockService* AdblockService::Get(content::BrowserContext* context,
                                    PrefService* prefs) {
  auto* service =
      static_cast<AdblockService*>(context->GetUserData(kServiceKey));
  if (!service) {
    auto owned = std::make_unique<AdblockService>(context, prefs);
    service = owned.get();
    context->SetUserData(kServiceKey, std::move(owned));
  }
  return service;
}

AdblockService::AdblockService(content::BrowserContext* context,
                               PrefService* prefs)
    : context_(context),
      prefs_(prefs),
      cache_path_(context->GetPath().AppendASCII("NativeAdblockRules.txt")),
      cache_task_runner_(base::ThreadPool::CreateSequencedTaskRunner(
          {base::MayBlock(), base::TaskPriority::USER_VISIBLE})) {
  if (context_->ShutdownStarted() ||
      !base::FeatureList::IsEnabled(kNativeAdblock) || !prefs_ ||
      !prefs_->FindPreference(kEnabledPref) ||
      !prefs_->FindPreference(kAllowedSitesPref) ||
      !prefs_->GetBoolean(kEnabledPref)) {
    initializing_ = false;
    return;
  }
  Initialize();
}

void AdblockService::Initialize() {
  initializing_ = true;
  initialization_timeout_.Start(FROM_HERE, base::Seconds(15), this,
                                &AdblockService::FinishInitialization);
  auto path = base::CommandLine::ForCurrentProcess()->GetSwitchValuePath(
      kRulesFileSwitch);
  if (path.empty()) {
    path = cache_path_;
  }
  cache_task_runner_->PostTaskAndReplyWithResult(
      FROM_HERE, base::BindOnce(&ReadRules, path),
      base::BindOnce(&AdblockService::LoadCachedRules,
                     weak_factory_.GetWeakPtr()));
}

AdblockService::~AdblockService() {
  weak_factory_.InvalidateWeakPtrs();
  FinishInitialization();
}

bool AdblockService::IsEnabledFor(const GURL& site) const {
  return !context_->ShutdownStarted() &&
         base::FeatureList::IsEnabled(kNativeAdblock) && prefs_ &&
         prefs_->FindPreference(kEnabledPref) &&
         prefs_->FindPreference(kAllowedSitesPref) &&
         prefs_->GetBoolean(kEnabledPref) &&
         !IsAllowedSite(site, prefs_->GetList(kAllowedSitesPref));
}

void AdblockService::LoadCachedRules(std::string rules) {
  if (context_->ShutdownStarted()) {
    FinishInitialization();
    return;
  }
  if (!rules.empty()) {
    LoadRules(std::move(rules));
  }
  if (!base::CommandLine::ForCurrentProcess()->HasSwitch(kRulesFileSwitch) &&
      !context_->IsOffTheRecord()) {
    DownloadLists();
    update_timer_.Start(FROM_HERE, base::Hours(24), this,
                        &AdblockService::DownloadLists);
  } else if (rules_.empty() && !engine_.is_bound()) {
    FinishInitialization();
  }
}

void AdblockService::LoadRules(std::string rules, base::OnceClosure ready) {
  if (context_->ShutdownStarted() || rules.empty() ||
      rules.size() > kMaxRulesSize || !base::IsStringUTF8(rules)) {
    FinishInitialization();
    if (ready) {
      std::move(ready).Run();
    }
    return;
  }
  if (!engine_.is_bound()) {
    content::ServiceProcessHost::Launch(
        engine_.BindNewPipeAndPassReceiver(),
        content::ServiceProcessHost::Options()
            .WithDisplayName(u"Native ad blocker")
            .Pass());
    engine_.set_disconnect_handler(base::BindOnce(
        &AdblockService::OnEngineDisconnected, weak_factory_.GetWeakPtr()));
  }
  engine_->LoadRules(
      rules,
      base::BindOnce(&AdblockService::OnRulesLoaded, weak_factory_.GetWeakPtr(),
                     std::string(rules), std::move(ready)));
}

void AdblockService::OnRulesLoaded(
    std::string rules,
    base::OnceClosure ready,
    std::optional<mojo_base::BigBuffer> snapshot) {
  if (!context_->ShutdownStarted() && snapshot &&
      snapshot->size() <= kMaxSnapshotSize) {
    auto mapped = base::ReadOnlySharedMemoryRegion::Create(snapshot->size());
    if (mapped.IsValid()) {
      mapped.mapping.GetMemoryAsSpan<uint8_t>().copy_from(
          base::span(*snapshot));
      snapshot_ = std::move(mapped.region);
      rules_ = std::move(rules);
      ++generation_;
      ready_ = true;
      if (!context_->IsOffTheRecord()) {
        cache_task_runner_->PostTask(
            FROM_HERE, base::BindOnce(
                           [](base::FilePath path, std::string text) {
                             base::ImportantFileWriter::WriteFileAtomically(
                                 path, text);
                           },
                           cache_path_, rules_));
      }
    }
  }
  FinishInitialization();
  if (ready) {
    std::move(ready).Run();
  }
}

void AdblockService::DownloadLists() {
  if (loader_ || context_->ShutdownStarted() ||
      !prefs_->GetBoolean(kEnabledPref)) {
    return;
  }
  next_list_ = 0;
  downloaded_rules_.clear();
  DownloadNextList();
}

void AdblockService::DownloadNextList() {
  auto request = std::make_unique<network::ResourceRequest>();
  request->url = GURL(kLists[next_list_]);
  request->credentials_mode = network::mojom::CredentialsMode::kOmit;
  constexpr auto annotation =
      net::DefineNetworkTrafficAnnotation("native_adblock_filter_lists", R"(
        semantics {
          sender: "Native ad blocker"
          description:
            "Downloads EasyList and EasyPrivacy for local advertisement and "
            "tracker filtering in a native-adblock-enabled Chromium build."
          trigger: "Profile startup and once every 24 hours while enabled."
          data: "No browsing URLs or user identifiers. Standard HTTP metadata."
          destination: WEBSITE
        }
        policy {
          cookies_allowed: NO
          setting:
            "Disabled by the NativeAdblock feature or native_adblock.enabled "
            "profile preference. No downloads in off-the-record profiles."
          policy_exception_justification:
            "Experimental downstream feature, disabled in standard builds."
        })");
  loader_ = network::SimpleURLLoader::Create(std::move(request), annotation);
  loader_->SetOnRedirectCallback(base::BindRepeating(
      [](base::WeakPtr<AdblockService> service, const GURL& url,
         const net::RedirectInfo& redirect,
         const network::mojom::URLResponseHead& response,
         std::vector<std::string>* removed_headers) {
        if (service && !redirect.new_url.SchemeIs("https")) {
          service->loader_.reset();
          service->downloaded_rules_.clear();
          service->FinishInitialization();
        }
      },
      weak_factory_.GetWeakPtr()));
  loader_->SetTimeoutDuration(base::Seconds(15));
  loader_->DownloadToString(
      context_->GetDefaultStoragePartition()
          ->GetURLLoaderFactoryForBrowserProcess()
          .get(),
      base::BindOnce(&AdblockService::OnListDownloaded,
                     weak_factory_.GetWeakPtr()),
      std::min(kMaxRulesSize / 2,
               network::SimpleURLLoader::kMaxBoundedStringDownloadSize));
}

void AdblockService::OnListDownloaded(std::optional<std::string> body) {
  loader_.reset();
  if (context_->ShutdownStarted() || !prefs_->GetBoolean(kEnabledPref) ||
      !body || !body->starts_with("[Adblock") ||
      downloaded_rules_.size() + body->size() + 1 > kMaxRulesSize) {
    downloaded_rules_.clear();
    FinishInitialization();
    return;
  }
  downloaded_rules_ += *body;
  downloaded_rules_ += "\n";
  if (++next_list_ < std::size(kLists)) {
    DownloadNextList();
  } else {
    LoadRules(std::move(downloaded_rules_));
  }
}

void AdblockService::OnEngineDisconnected() {
  engine_.reset();
  ready_ = false;
  FinishInitialization();
  // Reconnect on the next request instead of repeatedly restarting on bad data.
}

void AdblockService::FinishInitialization() {
  initializing_ = false;
  initialization_timeout_.Stop();
  auto pending = std::move(pending_checks_);
  for (auto& check : pending) {
    std::move(check).Run();
  }
}

void AdblockService::CheckRequest(const network::ResourceRequest& request,
                                  const GURL& site,
                                  base::OnceCallback<void(bool)> callback) {
  if (!IsEnabledFor(site) || !request.url.SchemeIsHTTPOrHTTPS()) {
    std::move(callback).Run(false);
    return;
  }
  if (!engine_.is_bound() && !initializing_) {
    if (rules_.empty()) {
      Initialize();
    } else {
      initializing_ = true;
      initialization_timeout_.Start(FROM_HERE, base::Seconds(15), this,
                                    &AdblockService::FinishInitialization);
      LoadRules(rules_);
    }
  }
  auto check = mojom::Request::New();
  check->url = request.url.spec();
  check->host = request.url.host();
  const auto initiator =
      request.request_initiator.value_or(url::Origin::Create(site));
  check->source_host = initiator.host();
  check->request_type = std::string(RequestType(request.destination));
  if (request.resource_type ==
      static_cast<int>(blink::mojom::ResourceType::kPing)) {
    check->request_type = "ping";
  }
  check->third_party = !net::registry_controlled_domains::SameDomainOrHost(
      request.url, initiator,
      net::registry_controlled_domains::INCLUDE_PRIVATE_REGISTRIES);
  check->method = request.method;
  auto wrapped =
      mojo::WrapCallbackWithDefaultInvokeIfNotRun(std::move(callback), false);
  if (initializing_) {
    pending_checks_.push_back(base::BindOnce(
        &AdblockService::CheckReadyRequest, weak_factory_.GetWeakPtr(),
        std::move(check), std::move(wrapped)));
    return;
  }
  CheckReadyRequest(std::move(check), std::move(wrapped));
}

void AdblockService::CheckReadyRequest(
    mojom::RequestPtr request,
    base::OnceCallback<void(bool)> callback) {
  if (context_->ShutdownStarted() || !ready_) {
    std::move(callback).Run(false);
    return;
  }
  engine_->CheckRequest(std::move(request), std::move(callback));
}

base::ReadOnlySharedMemoryRegion AdblockService::GetSnapshot() const {
  return snapshot_.IsValid() ? snapshot_.Duplicate()
                             : base::ReadOnlySharedMemoryRegion();
}

base::WeakPtr<AdblockService> AdblockService::GetWeakPtr() {
  return weak_factory_.GetWeakPtr();
}

void AdblockService::SetRulesForTesting(std::string rules,
                                        base::OnceClosure ready) {
  loader_.reset();
  update_timer_.Stop();
  LoadRules(std::move(rules), std::move(ready));
}

void AdblockService::DisconnectEngineForTesting() {
  OnEngineDisconnected();
}

void BindRulesetProvider(
    content::RenderFrameHost* frame,
    PrefService* prefs,
    mojo::PendingReceiver<mojom::RulesetProvider> receiver) {
  base::MakeSelfDeleting<RulesetProvider>(*frame, prefs, std::move(receiver));
}

GURL GetTopLevelSite(content::RenderFrameHost& frame) {
  auto* main = frame.GetMainFrame();
  const auto& url = main->GetLastCommittedURL();
  return url.SchemeIsHTTPOrHTTPS() ? url
                                   : main->GetLastCommittedOrigin().GetURL();
}

}  // namespace native_adblock
