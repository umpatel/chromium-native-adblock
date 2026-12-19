// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "components/native_adblock/engine.rs.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace native_adblock {

TEST(NativeAdblockEngineTest, BlocksMatchingRequestsAndHonorsExceptions) {
  auto engine =
      new_engine("||ads.example^$script\n@@||ads.example/allowed.js$script");
  EXPECT_TRUE(engine->blocked("https://ads.example/ad.js", "ads.example",
                              "news.example", "script", true, "GET"));
  EXPECT_FALSE(engine->blocked("https://ads.example/allowed.js", "ads.example",
                               "news.example", "script", true, "GET"));
  EXPECT_FALSE(engine->blocked("https://ads.example/photo.jpg", "ads.example",
                               "news.example", "image", true, "GET"));
}

TEST(NativeAdblockEngineTest, ImportantRulesOverrideExceptions) {
  auto engine = new_engine("||ads.example^$important\n@@||ads.example^");
  EXPECT_TRUE(engine->blocked("https://ads.example/ad.js", "ads.example",
                              "news.example", "script", true, "GET"));
}

TEST(NativeAdblockEngineTest, RespectsFirstPartyAndDomainRestrictions) {
  auto engine = new_engine("||ads.example^$third-party,domain=news.example");
  EXPECT_TRUE(engine->blocked("https://ads.example/ad.js", "ads.example",
                              "news.example", "script", true, "GET"));
  EXPECT_FALSE(engine->blocked("https://ads.example/ad.js", "ads.example",
                               "news.example", "script", false, "GET"));
  EXPECT_FALSE(engine->blocked("https://ads.example/ad.js", "ads.example",
                               "other.example", "script", true, "GET"));
}

TEST(NativeAdblockEngineTest, RoundTripsAndRejectsCorruptSnapshots) {
  auto engine = new_engine(
      "||ads.example^\n@@||ads.example/allowed.js$script\n"
      "*/exception.js$script\n@@*/exception.js$script");
  auto snapshot = engine->serialize();
  auto restored = new_engine("");
  ASSERT_TRUE(restored->deserialize(rust::Slice<const uint8_t>(snapshot)));
  EXPECT_TRUE(restored->blocked("https://ads.example/ad.js", "ads.example",
                                "news.example", "script", true, "GET"));
  EXPECT_FALSE(restored->blocked("https://ads.example/allowed.js",
                                 "ads.example", "news.example", "script", true,
                                 "GET"));
  EXPECT_FALSE(restored->blocked("https://ads.example/exception.js",
                                 "ads.example", "news.example", "script", true,
                                 "GET"));
  snapshot[0] ^= 0xff;
  EXPECT_FALSE(restored->deserialize(rust::Slice<const uint8_t>(snapshot)));
}

TEST(NativeAdblockEngineTest, RespectsMethodSpecificExceptions) {
  auto engine = new_engine(
      "||ads.example^$xmlhttprequest\n"
      "@@||ads.example^$xmlhttprequest,method=POST");
  EXPECT_TRUE(engine->blocked("https://ads.example/data", "ads.example",
                              "news.example", "xmlhttprequest", true, "GET"));
  EXPECT_FALSE(engine->blocked("https://ads.example/data", "ads.example",
                               "news.example", "xmlhttprequest", true, "POST"));
}

TEST(NativeAdblockEngineTest, ReturnsDomainAndGenericCosmeticSelectors) {
  auto engine = new_engine(
      "news.example##.sponsored\n##.advertisement\n"
      "news.example#@#.advertisement");
  rust::Vec<rust::String> classes;
  classes.emplace_back("advertisement");
  rust::Vec<rust::String> ids;
  auto selectors =
      engine->cosmetic_selectors("https://news.example/", classes, ids);
  ASSERT_EQ(selectors.size(), 1u);
  EXPECT_EQ(std::string(selectors[0]), ".sponsored");
  selectors =
      engine->cosmetic_selectors("https://other.example/", classes, ids);
  ASSERT_EQ(selectors.size(), 1u);
  EXPECT_EQ(std::string(selectors[0]), ".advertisement");
}

}  // namespace native_adblock
