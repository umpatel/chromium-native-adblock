// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "components/native_adblock/render_frame_agent.h"

#include <map>
#include <set>
#include <utility>

#include "base/functional/bind.h"
#include "base/memory/read_only_shared_memory_region.h"
#include "base/no_destructor.h"
#include "base/strings/string_tokenizer.h"
#include "base/strings/string_util.h"
#include "base/task/sequenced_task_runner.h"
#include "components/native_adblock/engine.rs.h"
#include "components/native_adblock/features.h"
#include "components/native_adblock/request_utils.h"
#include "content/public/renderer/render_frame.h"
#include "net/base/registry_controlled_domains/registry_controlled_domain.h"
#include "third_party/blink/public/platform/browser_interface_broker_proxy.h"
#include "third_party/blink/public/platform/web_document_subresource_filter.h"
#include "third_party/blink/public/platform/web_security_origin.h"
#include "third_party/blink/public/platform/web_url_request.h"
#include "third_party/blink/public/platform/web_worker_fetch_context.h"
#include "third_party/blink/public/web/web_document.h"
#include "third_party/blink/public/web/web_document_loader.h"
#include "third_party/blink/public/web/web_element.h"
#include "third_party/blink/public/web/web_local_frame.h"

namespace native_adblock {

class RendererEngine {
 public:
  explicit RendererEngine(base::ReadOnlySharedMemoryRegion region)
      : mapping_(region.Map()), engine_(new_engine("")) {
    valid_ = mapping_.IsValid() && mapping_.size() <= kMaxSnapshotSize &&
             engine_->deserialize(rust::Slice<const uint8_t>(mapping_));
  }

  bool Blocked(const GURL& url,
               const GURL& source,
               std::string_view type,
               std::string_view method) const {
    if (!valid_ || !(url.SchemeIsHTTPOrHTTPS() || url.SchemeIsWSOrWSS())) {
      return false;
    }
    return engine_->blocked(
        url.spec(), AsRustStr(url.host()), AsRustStr(source.host()),
        AsRustStr(type),
        !net::registry_controlled_domains::SameDomainOrHost(
            url, source,
            net::registry_controlled_domains::INCLUDE_PRIVATE_REGISTRIES),
        AsRustStr(method));
  }

  rust::Vec<rust::String> Selectors(const GURL& url,
                                    const rust::Vec<rust::String>& classes,
                                    const rust::Vec<rust::String>& ids) const {
    return valid_ ? engine_->cosmetic_selectors(url.spec(), classes, ids)
                  : rust::Vec<rust::String>();
  }

 private:
  static rust::Str AsRustStr(std::string_view value) {
    return value.empty() ? rust::Str("")
                         : rust::Str(value.data(), value.size());
  }

  base::ReadOnlySharedMemoryMapping mapping_;
  rust::Box<NativeEngine> engine_;
  bool valid_ = false;
};

namespace {

GURL DocumentURL(content::RenderFrame* frame) {
  auto document = frame->GetWebFrame()->GetDocument();
  GURL url(document.Url());
  return url.SchemeIsHTTPOrHTTPS()
             ? url
             : GURL(document.GetSecurityOrigin().ToString().Utf8());
}

std::shared_ptr<RendererEngine> CreateEngine(
    base::ReadOnlySharedMemoryRegion region) {
  // Rust's single-thread engine must also be destroyed on its owning sequence.
  return std::shared_ptr<RendererEngine>(
      new RendererEngine(std::move(region)),
      [runner = base::SequencedTaskRunner::GetCurrentDefault()](
          RendererEngine* engine) {
        if (runner->RunsTasksInCurrentSequence()) {
          delete engine;
        } else {
          runner->DeleteSoon(FROM_HERE, engine);
        }
      });
}

// Engines are shared only on the renderer main sequence, keyed by the immutable
// region's identity rather than a generation that can collide across profiles.
std::shared_ptr<RendererEngine> GetEngine(
    base::ReadOnlySharedMemoryRegion region) {
  static base::NoDestructor<
      std::map<base::UnguessableToken, std::weak_ptr<RendererEngine>>>
      engines;
  std::erase_if(*engines,
                [](const auto& entry) { return entry.second.expired(); });
  auto& cached = (*engines)[region.GetGUID()];
  if (auto engine = cached.lock()) {
    return engine;
  }
  auto engine = CreateEngine(std::move(region));
  cached = engine;
  return engine;
}

class Filter final : public blink::WebDocumentSubresourceFilter {
 public:
  Filter(std::shared_ptr<std::shared_ptr<RendererEngine>> engine,
         std::shared_ptr<bool> enabled,
         GURL source,
         uint64_t generation)
      : engine_(std::move(engine)),
        enabled_(std::move(enabled)),
        source_(std::move(source)),
        generation_(generation) {}

  LoadPolicy GetLoadPolicy(const blink::WebURL& url,
                           network::mojom::RequestDestination destination,
                           subresource_filter::ScopedRule* out_rule) override {
    return kAllow;
  }
  LoadPolicy GetLoadPolicyForRequest(
      const blink::WebURL& url,
      network::mojom::RequestDestination destination,
      const blink::WebURLRequest& request,
      subresource_filter::ScopedRule* out_rule) override {
    std::string_view type = RequestType(destination);
    if (request.GetRequestContext() ==
            blink::mojom::RequestContextType::BEACON ||
        request.GetRequestContext() == blink::mojom::RequestContextType::PING) {
      type = "ping";
    }
    return Check(url, type, request.HttpMethod().Utf8());
  }
  LoadPolicy GetLoadPolicyForWebSocketConnect(
      const blink::WebURL& url) override {
    return Check(url, "websocket", "GET");
  }
  LoadPolicy GetLoadPolicyForWebTransportConnect(
      const blink::WebURL& url) override {
    return Check(url, "other", "CONNECT");
  }
  void GetDomainSelectors(std::vector<std::string_view>& out) override {}
  bool MaybeHasStyleRule(uint32_t hash) override { return false; }
  void GetSelectorsByClass(std::string_view name,
                           uint32_t hash,
                           std::vector<std::string_view>& out) override {}
  void GetSelectorsById(std::string_view name,
                        uint32_t hash,
                        std::vector<std::string_view>& out) override {}
  bool IsDryRun() override { return false; }
  uint64_t GetRulesetId() const override { return generation_; }
  void ReportDisallowedLoad() override {}
  bool ShouldLogToConsole() override { return false; }

 private:
  LoadPolicy Check(const GURL& url,
                   std::string_view type,
                   std::string_view method = "") {
    return *enabled_ && *engine_ &&
                   (*engine_)->Blocked(url, source_, type, method)
               ? kDisallow
               : kAllow;
  }

  std::shared_ptr<std::shared_ptr<RendererEngine>> engine_;
  std::shared_ptr<bool> enabled_;
  GURL source_;
  uint64_t generation_;
};

class WorkerFilterBuilder final
    : public blink::WebDocumentSubresourceFilter::Builder {
 public:
  WorkerFilterBuilder(base::ReadOnlySharedMemoryRegion snapshot,
                      GURL source,
                      uint64_t generation)
      : snapshot_(std::move(snapshot)),
        source_(std::move(source)),
        generation_(generation) {}

  std::unique_ptr<blink::WebDocumentSubresourceFilter> Build() override {
    auto engine = CreateEngine(std::move(snapshot_));
    return std::make_unique<Filter>(
        std::make_shared<std::shared_ptr<RendererEngine>>(std::move(engine)),
        std::make_shared<bool>(true), source_, generation_);
  }

 private:
  base::ReadOnlySharedMemoryRegion snapshot_;
  GURL source_;
  uint64_t generation_;
};

}  // namespace

RenderFrameAgent::RenderFrameAgent(content::RenderFrame* frame)
    : RenderFrameObserver(frame) {
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(&RenderFrameAgent::InitializeInitialDocument,
                                weak_factory_.GetWeakPtr()));
}

RenderFrameAgent::~RenderFrameAgent() = default;

void RenderFrameAgent::OnDestruct() {
  delete this;
}

void RenderFrameAgent::InitializeInitialDocument() {
  // The initial empty document predates observer callbacks. Its initial broker
  // is already available; a later navigation initializes through commit
  // instead.
  if (engine_handle_ || !DocumentURL(render_frame()).SchemeIsHTTPOrHTTPS()) {
    return;
  }
  DidCreateNewDocument();
  BindConfiguration();
}

void RenderFrameAgent::DidCreateNewDocument() {
  refresh_timer_.Stop();
  provider_.reset();
  engine_.reset();
  engine_handle_ = std::make_shared<std::shared_ptr<RendererEngine>>();
  enabled_ = std::make_shared<bool>(false);
  generation_ = 0;
  snapshot_ = {};
  stylesheet_key_ = {};
  stylesheet_.clear();
  if (!DocumentURL(render_frame()).SchemeIsHTTPOrHTTPS()) {
    return;
  }
  render_frame()->GetWebFrame()->GetDocumentLoader()->AddSubresourceFilter(
      std::make_unique<Filter>(engine_handle_, enabled_,
                               DocumentURL(render_frame()), generation_));
}

void RenderFrameAgent::DidCommitProvisionalLoad(ui::PageTransition transition) {
  if (!DocumentURL(render_frame()).SchemeIsHTTPOrHTTPS()) {
    return;
  }
  // The commit acknowledgment precedes this callback. Requesting the provider
  // earlier would bind it to the previous document's interface broker.
  BindConfiguration();
}

void RenderFrameAgent::BindConfiguration() {
  render_frame()->GetBrowserInterfaceBroker().GetInterface(
      provider_.BindNewPipeAndPassReceiver());
  auto weak_this = weak_factory_.GetWeakPtr();
  const auto document_engine = engine_handle_;
  Refresh();
  if (!weak_this || document_engine != engine_handle_) {
    return;
  }
  refresh_timer_.Start(FROM_HERE, base::Seconds(1), this,
                       &RenderFrameAgent::Refresh);
}

void RenderFrameAgent::DidCreateDocumentElement() {
  ApplyCosmetics();
}

void RenderFrameAgent::DidDispatchDOMContentLoadedEvent() {
  ApplyCosmetics();
}

void RenderFrameAgent::Refresh() {
  auto weak_this = weak_factory_.GetWeakPtr();
  const auto document_engine = engine_handle_;
  bool enabled = false;
  uint64_t generation = 0;
  base::ReadOnlySharedMemoryRegion snapshot;
  if (!provider_.is_bound() ||
      !provider_->GetConfiguration(&enabled, &snapshot, &generation)) {
    enabled = false;
  }
  if (!weak_this || document_engine != engine_handle_) {
    return;
  }
  if (!enabled_) {
    enabled_ = std::make_shared<bool>(enabled);
  } else {
    *enabled_ = enabled;
  }
  if (snapshot.IsValid() && generation != generation_) {
    snapshot_ = snapshot.Duplicate();
    engine_ = GetEngine(std::move(snapshot));
    *engine_handle_ = engine_;
    generation_ = generation;
  }

  ApplyCosmetics();
}

void RenderFrameAgent::WillCreateWorkerFetchContext(
    blink::WebWorkerFetchContext* context) {
  if (snapshot_.IsValid() && enabled_ && *enabled_) {
    context->AddSubresourceFilterBuilder(std::make_unique<WorkerFilterBuilder>(
        snapshot_.Duplicate(), DocumentURL(render_frame()), generation_));
  }
}

void RenderFrameAgent::ApplyCosmetics() {
  auto document = render_frame()->GetWebFrame()->GetDocument();
  if (!engine_ || !enabled_ || !*enabled_) {
    if (!stylesheet_key_.IsEmpty()) {
      document.RemoveInsertedStyleSheet(stylesheet_key_,
                                        blink::WebCssOrigin::kUser);
      stylesheet_key_ = {};
      stylesheet_.clear();
    }
    return;
  }
  std::set<std::string> classes;
  std::set<std::string> ids;
  auto root = document.DocumentElement();
  if (!root) {
    return;
  }
  size_t scanned = 0;
  for (blink::WebNode node = root;
       node && scanned++ < 10000 && classes.size() + ids.size() < 4096;
       node = node.NextInFlatTree(root)) {
    if (!node.IsElementNode()) {
      continue;
    }
    auto element = node.To<blink::WebElement>();
    auto attribute = element.GetAttribute(blink::WebString::FromUtf8("class"));
    if (attribute.length() <= 64 * 1024) {
      const auto names = attribute.Utf8();
      base::StringTokenizer tokens(names, base::kWhitespaceASCII);
      while (classes.size() + ids.size() < 4096) {
        const auto token = tokens.GetNextTokenView();
        if (!token) {
          break;
        }
        classes.insert(std::string(*token));
      }
    }
    auto id = element.GetIdAttribute();
    if (!id.IsEmpty() && id.length() <= 4096 &&
        classes.size() + ids.size() < 4096) {
      ids.insert(id.Utf8());
    }
  }
  rust::Vec<rust::String> class_names;
  rust::Vec<rust::String> id_names;
  for (const auto& name : classes) {
    class_names.emplace_back(name);
  }
  for (const auto& name : ids) {
    id_names.emplace_back(name);
  }
  auto selectors =
      engine_->Selectors(DocumentURL(render_frame()), class_names, id_names);
  std::string css;
  constexpr std::string_view kHideRule = "{display:none!important;}\n";
  for (const auto& selector : selectors) {
    if (selector.size() + kHideRule.size() > 1024 * 1024 - css.size()) {
      break;
    }
    css.append(selector.data(), selector.size());
    css += kHideRule;
  }
  if (css == stylesheet_) {
    return;
  }
  if (!stylesheet_key_.IsEmpty()) {
    document.RemoveInsertedStyleSheet(stylesheet_key_,
                                      blink::WebCssOrigin::kUser);
  }
  stylesheet_ = std::move(css);
  stylesheet_key_ =
      stylesheet_.empty()
          ? blink::WebString()
          : document.InsertStyleSheet(blink::WebString::FromUtf8(stylesheet_),
                                      nullptr, blink::WebCssOrigin::kUser);
}

}  // namespace native_adblock
