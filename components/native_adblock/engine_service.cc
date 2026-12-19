// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "components/native_adblock/engine_service.h"

#include <utility>

#include "components/native_adblock/features.h"
#include "mojo/public/cpp/base/big_buffer.h"

namespace native_adblock {

EngineService::EngineService(
    mojo::PendingReceiver<mojom::EngineService> receiver)
    : engine_(new_engine("")), receiver_(this, std::move(receiver)) {}

EngineService::~EngineService() = default;

void EngineService::LoadRules(const std::string& rules,
                              LoadRulesCallback callback) {
  if (rules.empty() || rules.size() > kMaxRulesSize) {
    std::move(callback).Run(std::nullopt);
    return;
  }
  auto replacement = new_engine(rules);
  auto snapshot = replacement->serialize();
  if (snapshot.size() > kMaxSnapshotSize) {
    std::move(callback).Run(std::nullopt);
    return;
  }
  engine_ = std::move(replacement);
  std::move(callback).Run(mojo_base::BigBuffer(base::span(snapshot)));
}

void EngineService::CheckRequest(mojom::RequestPtr request,
                                 CheckRequestCallback callback) {
  std::move(callback).Run(engine_->blocked(
      request->url, request->host, request->source_host, request->request_type,
      request->third_party, request->method));
}

}  // namespace native_adblock
