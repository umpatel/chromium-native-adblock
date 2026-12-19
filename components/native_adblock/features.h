// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef COMPONENTS_NATIVE_ADBLOCK_FEATURES_H_
#define COMPONENTS_NATIVE_ADBLOCK_FEATURES_H_

#include <cstddef>

#include "base/feature_list.h"

namespace native_adblock {

BASE_DECLARE_FEATURE(kNativeAdblock);
inline constexpr char kEnabledPref[] = "native_adblock.enabled";
inline constexpr char kAllowedSitesPref[] = "native_adblock.allowed_sites";
inline constexpr char kRulesFileSwitch[] = "native-adblock-rules";
inline constexpr size_t kMaxRulesSize = 16 * 1024 * 1024;
inline constexpr size_t kMaxSnapshotSize = 64 * 1024 * 1024;

}  // namespace native_adblock

#endif  // COMPONENTS_NATIVE_ADBLOCK_FEATURES_H_
