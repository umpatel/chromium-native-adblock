// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef COMPONENTS_NATIVE_ADBLOCK_ADBLOCK_SERVICE_H_
#define COMPONENTS_NATIVE_ADBLOCK_ADBLOCK_SERVICE_H_

#include <memory>
#include <optional>
#include <string>
#include <vector>

#include "base/files/file_path.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/read_only_shared_memory_region.h"
#include "base/memory/weak_ptr.h"
#include "base/supports_user_data.h"
#include "base/task/sequenced_task_runner.h"
#include "base/timer/timer.h"
#include "components/native_adblock/native_adblock.mojom.h"
#include "mojo/public/cpp/base/big_buffer.h"
#include "mojo/public/cpp/bindings/remote.h"

class GURL;
class PrefRegistrySimple;
class PrefService;

namespace content {
class BrowserContext;
class RenderFrameHost;
}  // namespace content

namespace network {
class SimpleURLLoader;
struct ResourceRequest;
}  // namespace network

namespace native_adblock {

class AdblockService final : public base::SupportsUserData::Data {
 public:
  static void RegisterProfilePrefs(PrefRegistrySimple* registry);
  static AdblockService* Get(content::BrowserContext* context,
                             PrefService* prefs);

  AdblockService(content::BrowserContext* context, PrefService* prefs);
  ~AdblockService() override;

  bool IsEnabledFor(const GURL& site) const;
  void CheckRequest(const network::ResourceRequest& request,
                    const GURL& site,
                    base::OnceCallback<void(bool)> callback);
  base::ReadOnlySharedMemoryRegion GetSnapshot() const;
  uint64_t generation() const { return generation_; }
  base::WeakPtr<AdblockService> GetWeakPtr();
  void SetRulesForTesting(std::string rules, base::OnceClosure ready);
  void DisconnectEngineForTesting();

 private:
  void LoadCachedRules(std::string rules);
  void Initialize();
  void LoadRules(std::string rules, base::OnceClosure ready = {});
  void OnRulesLoaded(std::string rules,
                     base::OnceClosure ready,
                     std::optional<mojo_base::BigBuffer> snapshot);
  void DownloadLists();
  void DownloadNextList();
  void OnListDownloaded(std::optional<std::string> body);
  void OnEngineDisconnected();
  void FinishInitialization();
  void CheckReadyRequest(mojom::RequestPtr request,
                         base::OnceCallback<void(bool)> callback);

  raw_ptr<content::BrowserContext> context_;
  raw_ptr<PrefService> prefs_;
  base::FilePath cache_path_;
  scoped_refptr<base::SequencedTaskRunner> cache_task_runner_;
  mojo::Remote<mojom::EngineService> engine_;
  base::ReadOnlySharedMemoryRegion snapshot_;
  std::string rules_;
  std::string downloaded_rules_;
  std::unique_ptr<network::SimpleURLLoader> loader_;
  size_t next_list_ = 0;
  uint64_t generation_ = 0;
  bool initializing_ = true;
  bool ready_ = false;
  std::vector<base::OnceClosure> pending_checks_;
  base::OneShotTimer initialization_timeout_;
  base::RepeatingTimer update_timer_;
  base::WeakPtrFactory<AdblockService> weak_factory_{this};
};

void BindRulesetProvider(
    content::RenderFrameHost* frame,
    PrefService* prefs,
    mojo::PendingReceiver<mojom::RulesetProvider> receiver);

GURL GetTopLevelSite(content::RenderFrameHost& frame);

}  // namespace native_adblock

#endif  // COMPONENTS_NATIVE_ADBLOCK_ADBLOCK_SERVICE_H_
