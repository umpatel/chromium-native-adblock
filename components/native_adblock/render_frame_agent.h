// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef COMPONENTS_NATIVE_ADBLOCK_RENDER_FRAME_AGENT_H_
#define COMPONENTS_NATIVE_ADBLOCK_RENDER_FRAME_AGENT_H_

#include <memory>
#include <string>

#include "base/memory/read_only_shared_memory_region.h"
#include "base/memory/weak_ptr.h"
#include "base/timer/timer.h"
#include "components/native_adblock/native_adblock.mojom.h"
#include "content/public/renderer/render_frame_observer.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "third_party/blink/public/platform/web_string.h"

namespace native_adblock {

class RendererEngine;

class RenderFrameAgent final : public content::RenderFrameObserver {
 public:
  explicit RenderFrameAgent(content::RenderFrame* frame);
  ~RenderFrameAgent() override;
  void DidCreateNewDocument() override;
  void DidCommitProvisionalLoad(ui::PageTransition transition) override;
  void DidCreateDocumentElement() override;
  void DidDispatchDOMContentLoadedEvent() override;
  void WillCreateWorkerFetchContext(blink::WebWorkerFetchContext*) override;
  void OnDestruct() override;

 private:
  void InitializeInitialDocument();
  void BindConfiguration();
  void Refresh();
  void ApplyCosmetics();

  mojo::Remote<mojom::RulesetProvider> provider_;
  std::shared_ptr<RendererEngine> engine_;
  std::shared_ptr<std::shared_ptr<RendererEngine>> engine_handle_;
  std::shared_ptr<bool> enabled_;
  base::RepeatingTimer refresh_timer_;
  blink::WebString stylesheet_key_;
  std::string stylesheet_;
  uint64_t generation_ = 0;
  base::ReadOnlySharedMemoryRegion snapshot_;
  base::WeakPtrFactory<RenderFrameAgent> weak_factory_{this};
};

}  // namespace native_adblock

#endif  // COMPONENTS_NATIVE_ADBLOCK_RENDER_FRAME_AGENT_H_
