// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef COMPONENTS_NATIVE_ADBLOCK_PROXYING_URL_LOADER_FACTORY_H_
#define COMPONENTS_NATIVE_ADBLOCK_PROXYING_URL_LOADER_FACTORY_H_

#include "content/public/browser/content_browser_client.h"

class PrefService;

namespace network {
class URLLoaderFactoryBuilder;
}

namespace native_adblock {

void MaybeProxyRequest(content::BrowserContext* context,
                       PrefService* prefs,
                       content::RenderFrameHost* frame,
                       content::ContentBrowserClient::URLLoaderFactoryType type,
                       const url::Origin& initiator,
                       const net::IsolationInfo& isolation_info,
                       network::URLLoaderFactoryBuilder& factory_builder);

}  // namespace native_adblock

#endif  // COMPONENTS_NATIVE_ADBLOCK_PROXYING_URL_LOADER_FACTORY_H_
