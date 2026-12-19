// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef COMPONENTS_NATIVE_ADBLOCK_ENGINE_SERVICE_H_
#define COMPONENTS_NATIVE_ADBLOCK_ENGINE_SERVICE_H_

#include "components/native_adblock/engine.rs.h"
#include "components/native_adblock/native_adblock.mojom.h"
#include "mojo/public/cpp/bindings/receiver.h"

namespace native_adblock {

class EngineService final : public mojom::EngineService {
 public:
  explicit EngineService(mojo::PendingReceiver<mojom::EngineService> receiver);
  ~EngineService() override;

  void LoadRules(const std::string& rules, LoadRulesCallback callback) override;
  void CheckRequest(mojom::RequestPtr request,
                    CheckRequestCallback callback) override;

 private:
  rust::Box<NativeEngine> engine_;
  mojo::Receiver<mojom::EngineService> receiver_;
};

}  // namespace native_adblock

#endif  // COMPONENTS_NATIVE_ADBLOCK_ENGINE_SERVICE_H_
