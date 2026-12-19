// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "components/native_adblock/request_utils.h"

#include "testing/gtest/include/gtest/gtest.h"

namespace native_adblock {

TEST(NativeAdblockRequestTest, MapsFramesAndWorkersToFilterTypes) {
  using Destination = network::mojom::RequestDestination;
  EXPECT_EQ(RequestType(Destination::kIframe), "subdocument");
  EXPECT_EQ(RequestType(Destination::kWorker), "script");
  EXPECT_EQ(RequestType(Destination::kEmpty), "xmlhttprequest");
}

TEST(NativeAdblockRequestTest, AllowlistUsesExactOrigins) {
  base::ListValue allowed;
  allowed.Append("https://news.example");
  EXPECT_TRUE(IsAllowedSite(GURL("https://news.example/story"), allowed));
  EXPECT_FALSE(IsAllowedSite(GURL("http://news.example/story"), allowed));
  EXPECT_FALSE(IsAllowedSite(GURL("https://news.example.evil/story"), allowed));
  EXPECT_FALSE(IsAllowedSite(GURL("https://sub.news.example/story"), allowed));
  EXPECT_TRUE(IsAllowedSite(GURL("chrome://settings/"), allowed));
}

}  // namespace native_adblock
