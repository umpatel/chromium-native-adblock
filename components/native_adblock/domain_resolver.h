// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef COMPONENTS_NATIVE_ADBLOCK_DOMAIN_RESOLVER_H_
#define COMPONENTS_NATIVE_ADBLOCK_DOMAIN_RESOLVER_H_

#include <memory>
#include <string>

namespace native_adblock {

std::unique_ptr<std::string> RegistrableDomain(const std::string& host);
bool IsPublicSuffix(const std::string& host);

}  // namespace native_adblock

#endif  // COMPONENTS_NATIVE_ADBLOCK_DOMAIN_RESOLVER_H_
