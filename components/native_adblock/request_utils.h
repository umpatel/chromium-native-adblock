// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef COMPONENTS_NATIVE_ADBLOCK_REQUEST_UTILS_H_
#define COMPONENTS_NATIVE_ADBLOCK_REQUEST_UTILS_H_

#include <string>
#include <string_view>

#include "base/values.h"
#include "services/network/public/mojom/fetch_api.mojom-shared.h"
#include "url/gurl.h"

namespace native_adblock {

std::string_view RequestType(network::mojom::RequestDestination destination);
bool IsAllowedSite(const GURL& site, const base::ListValue& allowed_sites);

}  // namespace native_adblock

#endif  // COMPONENTS_NATIVE_ADBLOCK_REQUEST_UTILS_H_
