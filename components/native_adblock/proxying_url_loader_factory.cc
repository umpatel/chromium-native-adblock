// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "components/native_adblock/proxying_url_loader_factory.h"

#include <utility>

#include "base/functional/bind.h"
#include "base/memory/self_deleting.h"
#include "base/timer/timer.h"
#include "components/native_adblock/adblock_service.h"
#include "components/native_adblock/features.h"
#include "components/prefs/pref_service.h"
#include "content/public/browser/render_frame_host.h"
#include "mojo/public/cpp/bindings/receiver.h"
#include "net/base/isolation_info.h"
#include "net/base/net_errors.h"
#include "net/url_request/redirect_info.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/self_deleting_url_loader_factory.h"
#include "services/network/public/cpp/url_loader_completion_status.h"
#include "services/network/public/cpp/url_loader_factory_builder.h"
#include "services/network/public/mojom/early_hints.mojom.h"
#include "services/network/public/mojom/url_loader.mojom.h"
#include "services/network/public/mojom/url_response_head.mojom.h"

namespace native_adblock {
namespace {

class Request final : public network::mojom::URLLoader,
                      public network::mojom::URLLoaderClient,
                      public base::SelfDeleting {
 public:
  Request(base::WeakPtr<AdblockService> service,
          GURL site,
          mojo::PendingRemote<network::mojom::URLLoaderFactory> factory,
          mojo::PendingReceiver<network::mojom::URLLoader> receiver,
          int32_t request_id,
          uint32_t options,
          network::ResourceRequest request,
          mojo::PendingRemote<network::mojom::URLLoaderClient> client,
          net::MutableNetworkTrafficAnnotationTag annotation,
          base::SelfDeletingPassKey key)
      : SelfDeleting(key),
        service_(service),
        site_(std::move(site)),
        factory_(std::move(factory)),
        receiver_(this, std::move(receiver)),
        request_id_(request_id),
        options_(options),
        request_(std::move(request)),
        client_(std::move(client)),
        annotation_(annotation) {
    receiver_.set_disconnect_handler(base::BindOnce(
        &Request::Fail, weak_factory_.GetWeakPtr(), net::ERR_ABORTED));
    client_.set_disconnect_handler(base::BindOnce(
        &Request::Fail, weak_factory_.GetWeakPtr(), net::ERR_ABORTED));
    Check(false);
  }

  void FollowRedirect(
      network::HttpRequestHeadersUpdateParams headers_update_params,
      const std::optional<GURL>& new_url) override {
    // A rewritten redirect must be checked before it is followed.
    if (new_url) {
      request_.url = *new_url;
    }
    headers_update_ = std::move(headers_update_params);
    new_url_ = new_url;
    Check(true);
  }

  void SetPriority(net::RequestPriority priority,
                   int32_t intra_priority_value) override {
    request_.priority = priority;
    if (loader_.is_bound()) {
      loader_->SetPriority(priority, intra_priority_value);
    }
  }

  void OnReceiveEarlyHints(network::mojom::EarlyHintsPtr hints) override {
    client_->OnReceiveEarlyHints(std::move(hints));
  }

  void OnReceiveResponse(
      network::mojom::URLResponseHeadPtr head,
      mojo::ScopedDataPipeConsumerHandle body,
      std::optional<mojo_base::BigBuffer> metadata) override {
    client_->OnReceiveResponse(std::move(head), std::move(body),
                               std::move(metadata));
  }

  void OnReceiveRedirect(const net::RedirectInfo& info,
                         network::mojom::URLResponseHeadPtr head) override {
    request_.url = info.new_url;
    request_.method = info.new_method;
    client_->OnReceiveRedirect(info, std::move(head));
  }

  void OnUploadProgress(int64_t current,
                        int64_t total,
                        OnUploadProgressCallback callback) override {
    client_->OnUploadProgress(current, total, std::move(callback));
  }

  void OnTransferSizeUpdated(int32_t diff) override {
    client_->OnTransferSizeUpdated(diff);
  }

  void OnComplete(const network::URLLoaderCompletionStatus& status) override {
    client_->OnComplete(status);
    delete this;
  }

 private:
  ~Request() override = default;

  void Check(bool redirect) {
    checking_ = true;
    const uint64_t check_id = ++check_id_;
    timeout_.Start(
        FROM_HERE, base::Seconds(20),
        base::BindOnce(&Request::OnChecked, weak_factory_.GetWeakPtr(),
                       check_id, redirect, false));
    if (!service_) {
      OnChecked(check_id, redirect, false);
      return;
    }
    const auto site =
        request_.destination == network::mojom::RequestDestination::kDocument
            ? request_.url
            : site_;
    service_->CheckRequest(
        request_, site,
        base::BindOnce(&Request::OnChecked, weak_factory_.GetWeakPtr(),
                       check_id, redirect));
  }

  void OnChecked(uint64_t check_id, bool redirect, bool blocked) {
    if (!checking_ || check_id != check_id_) {
      return;
    }
    checking_ = false;
    timeout_.Stop();
    const auto site =
        request_.destination == network::mojom::RequestDestination::kDocument
            ? request_.url
            : site_;
    if (blocked && service_ && service_->IsEnabledFor(site)) {
      Fail(net::ERR_BLOCKED_BY_CLIENT);
      return;
    }
    if (redirect) {
      loader_->FollowRedirect(std::move(headers_update_), new_url_);
    } else {
      factory_->CreateLoaderAndStart(
          loader_.BindNewPipeAndPassReceiver(), request_id_, options_, request_,
          client_receiver_.BindNewPipeAndPassRemote(), annotation_);
      // Completion uses the client pipe; the loader pipe may close first.
      client_receiver_.set_disconnect_handler(base::BindOnce(
          &Request::Fail, weak_factory_.GetWeakPtr(), net::ERR_FAILED));
    }
  }

  void Fail(int error) {
    client_->OnComplete(network::URLLoaderCompletionStatus(error));
    delete this;
  }

  base::WeakPtr<AdblockService> service_;
  GURL site_;
  mojo::Remote<network::mojom::URLLoaderFactory> factory_;
  mojo::Receiver<network::mojom::URLLoader> receiver_;
  int32_t request_id_;
  uint32_t options_;
  network::ResourceRequest request_;
  mojo::Remote<network::mojom::URLLoaderClient> client_;
  net::MutableNetworkTrafficAnnotationTag annotation_;
  mojo::Remote<network::mojom::URLLoader> loader_;
  mojo::Receiver<network::mojom::URLLoaderClient> client_receiver_{this};
  network::HttpRequestHeadersUpdateParams headers_update_;
  std::optional<GURL> new_url_;
  base::OneShotTimer timeout_;
  uint64_t check_id_ = 0;
  bool checking_ = false;
  base::WeakPtrFactory<Request> weak_factory_{this};
};

class Factory final : public network::SelfDeletingURLLoaderFactory {
 public:
  Factory(mojo::PendingReceiver<network::mojom::URLLoaderFactory> receiver,
          mojo::PendingRemote<network::mojom::URLLoaderFactory> remote,
          base::WeakPtr<AdblockService> service,
          GURL site,
          base::SelfDeletingPassKey key)
      : SelfDeletingURLLoaderFactory(std::move(receiver), key),
        target_(std::move(remote)),
        service_(service),
        site_(std::move(site)) {
    target_.set_disconnect_handler(base::BindOnce(
        &Factory::DisconnectReceiversAndDestroy, base::Unretained(this)));
  }

  void CreateLoaderAndStart(
      mojo::PendingReceiver<network::mojom::URLLoader> receiver,
      int32_t request_id,
      uint32_t options,
      const network::ResourceRequest& request,
      mojo::PendingRemote<network::mojom::URLLoaderClient> client,
      const net::MutableNetworkTrafficAnnotationTag& annotation) override {
    mojo::PendingRemote<network::mojom::URLLoaderFactory> factory;
    target_->Clone(factory.InitWithNewPipeAndPassReceiver());
    base::MakeSelfDeleting<Request>(service_, site_, std::move(factory),
                                    std::move(receiver), request_id, options,
                                    request, std::move(client), annotation);
  }

 private:
  ~Factory() override = default;

  mojo::Remote<network::mojom::URLLoaderFactory> target_;
  base::WeakPtr<AdblockService> service_;
  GURL site_;
};

}  // namespace

void MaybeProxyRequest(content::BrowserContext* context,
                       PrefService* prefs,
                       content::RenderFrameHost* frame,
                       content::ContentBrowserClient::URLLoaderFactoryType type,
                       const url::Origin& initiator,
                       const net::IsolationInfo& isolation_info,
                       network::URLLoaderFactoryBuilder& factory_builder) {
  if (!base::FeatureList::IsEnabled(kNativeAdblock) ||
      type == content::ContentBrowserClient::URLLoaderFactoryType::kDownload ||
      !prefs || !prefs->FindPreference(kEnabledPref) ||
      !prefs->FindPreference(kAllowedSitesPref)) {
    return;
  }
  GURL site = isolation_info.top_frame_origin()
                  ? isolation_info.top_frame_origin()->GetURL()
                  : initiator.GetURL();
  // A committing document's factory can be created before its frame URL is
  // updated. Prefer the isolation info describing that factory's document.
  if (!site.SchemeIsHTTPOrHTTPS() && frame) {
    site = GetTopLevelSite(*frame);
  }
  auto* service = AdblockService::Get(context, prefs);
  auto [receiver, remote] = factory_builder.Append();
  base::MakeSelfDeleting<Factory>(std::move(receiver), std::move(remote),
                                  service->GetWeakPtr(), std::move(site));
}

}  // namespace native_adblock
