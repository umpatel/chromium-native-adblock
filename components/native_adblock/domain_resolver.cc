// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "components/native_adblock/domain_resolver.h"

#include "net/base/registry_controlled_domains/registry_controlled_domain.h"

namespace native_adblock {

bool IsPublicSuffix(const std::string& host) {
  return net::registry_controlled_domains::HostIsRegistryIdentifier(
      host, net::registry_controlled_domains::INCLUDE_PRIVATE_REGISTRIES);
}

std::unique_ptr<std::string> RegistrableDomain(const std::string& host) {
  return std::make_unique<std::string>(
      net::registry_controlled_domains::GetDomainAndRegistry(
          host, net::registry_controlled_domains::INCLUDE_PRIVATE_REGISTRIES));
}

}  // namespace native_adblock
