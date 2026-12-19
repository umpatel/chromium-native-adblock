// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "components/native_adblock/request_utils.h"

namespace native_adblock {

std::string_view RequestType(network::mojom::RequestDestination destination) {
  using Destination = network::mojom::RequestDestination;
  switch (destination) {
    case Destination::kDocument:
      return "document";
    case Destination::kFrame:
    case Destination::kIframe:
      return "subdocument";
    case Destination::kScript:
    case Destination::kWorker:
    case Destination::kSharedWorker:
    case Destination::kServiceWorker:
      return "script";
    case Destination::kStyle:
      return "stylesheet";
    case Destination::kImage:
      return "image";
    case Destination::kFont:
      return "font";
    case Destination::kAudio:
    case Destination::kVideo:
    case Destination::kTrack:
      return "media";
    case Destination::kObject:
    case Destination::kEmbed:
      return "object";
    case Destination::kEmpty:
      return "xmlhttprequest";
    case Destination::kReport:
      return "csp_report";
    default:
      return "other";
  }
}

bool IsAllowedSite(const GURL& site, const base::ListValue& allowed_sites) {
  if (!site.SchemeIsHTTPOrHTTPS()) {
    return true;
  }
  for (const auto& value : allowed_sites) {
    if (!value.is_string()) {
      continue;
    }
    GURL allowed(value.GetString());
    if (allowed.SchemeIsHTTPOrHTTPS() &&
        allowed.DeprecatedGetOriginAsURL() == site.DeprecatedGetOriginAsURL()) {
      return true;
    }
  }
  return false;
}

}  // namespace native_adblock
