// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include <atomic>
#include <memory>
#include <string>

#include "base/command_line.h"
#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/functional/bind.h"
#include "base/test/scoped_feature_list.h"
#include "base/test/test_future.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/tab_list/tab_list_interface.h"
#include "chrome/test/base/in_process_browser_test.h"
#include "chrome/test/base/ui_test_utils.h"
#include "components/native_adblock/adblock_service.h"
#include "components/native_adblock/features.h"
#include "components/prefs/pref_service.h"
#include "content/public/browser/web_contents.h"
#include "content/public/test/browser_test.h"
#include "content/public/test/browser_test_utils.h"
#include "net/http/http_status_code.h"
#include "net/test/embedded_test_server/embedded_test_server.h"
#include "net/test/embedded_test_server/http_response.h"

namespace native_adblock {

class NativeAdblockBrowserTest : public InProcessBrowserTest {
 public:
  void SetUp() override {
    ASSERT_TRUE(directory_.CreateUniqueTempDir());
    rules_path_ = directory_.GetPath().AppendASCII("rules.txt");
    ASSERT_TRUE(base::WriteFile(rules_path_,
                                "*/blocked.js$script\n"
                                "*/blocked-fetch$xmlhttprequest\n"
                                "*/blocked-target$xmlhttprequest\n"
                                "*/blocked-worker$xmlhttprequest\n"
                                "*/method-target$xmlhttprequest\n"
                                "@@*/method-target$xmlhttprequest,method=POST\n"
                                "*/blocked-beacon$ping\n"
                                "*/exception.js$script\n"
                                "@@*/exception.js$script\n"
                                "127.0.0.1##.sponsor\n"
                                "##.advertisement\n"));
    InProcessBrowserTest::SetUp();
  }

  void SetUpCommandLine(base::CommandLine* command_line) override {
    command_line->AppendSwitchPath(kRulesFileSwitch, rules_path_);
  }

  void SetUpOnMainThread() override {
    embedded_test_server()->RegisterRequestHandler(base::BindRepeating(
        &NativeAdblockBrowserTest::HandleRequest, base::Unretained(this)));
    ASSERT_TRUE(embedded_test_server()->Start());
  }

 protected:
  content::WebContents* contents() {
    return GetTabListInterface()->GetActiveTab()->GetContents();
  }

  std::atomic<int> blocked_requests_{0};
  std::atomic<int> allowed_requests_{0};
  std::atomic<int> exception_requests_{0};
  std::atomic<int> redirect_requests_{0};
  std::atomic<int> method_requests_{0};

 private:
  std::unique_ptr<net::test_server::HttpResponse> HandleRequest(
      const net::test_server::HttpRequest& request) {
    auto response = std::make_unique<net::test_server::BasicHttpResponse>();
    response->set_code(net::HTTP_OK);
    response->set_content_type("text/html");
    if (request.relative_url == "/sandbox-page") {
      response->set_content(
          "<!doctype html><iframe sandbox='allow-scripts' "
          "src='/sandbox-child'></iframe>");
    } else if (request.relative_url.starts_with("/blocked")) {
      ++blocked_requests_;
      response->set_content("window.blockedScript = true;");
      response->set_content_type("text/javascript");
    } else if (request.relative_url == "/allowed.js") {
      ++allowed_requests_;
      response->set_content("window.allowedScript = true;");
      response->set_content_type("text/javascript");
    } else if (request.relative_url == "/exception.js") {
      ++exception_requests_;
      response->set_content("window.exceptionScript = true;");
      response->set_content_type("text/javascript");
    } else if (request.relative_url == "/redirect") {
      ++redirect_requests_;
      response->set_code(net::HTTP_FOUND);
      response->AddCustomHeader("Location", "/blocked-target");
    } else if (request.relative_url == "/worker.js") {
      response->set_content(
          "fetch('/blocked-worker').then(() => postMessage('allowed'),"
          " () => postMessage('blocked'));");
      response->set_content_type("text/javascript");
    } else if (request.relative_url == "/method-target") {
      ++method_requests_;
      response->set_content("allowed");
    } else {
      response->set_content(
          "<!doctype html><div id='ad' class='sponsor'>Sponsored</div>"
          "<script src='/blocked.js'></script>"
          "<script src='/allowed.js'></script>"
          "<script src='/exception.js'></script>");
    }
    return response;
  }

  base::ScopedTempDir directory_;
  base::FilePath rules_path_;
};

IN_PROC_BROWSER_TEST_F(NativeAdblockBrowserTest,
                       BlocksBeforeNetworkAndHonorsException) {
  ASSERT_TRUE(ui_test_utils::NavigateToURL(
      browser(), embedded_test_server()->GetURL("/page")));
  EXPECT_EQ(true, content::EvalJs(contents(), "window.allowedScript"));
  EXPECT_EQ(true, content::EvalJs(contents(), "window.exceptionScript"));
  EXPECT_EQ("undefined",
            content::EvalJs(contents(), "typeof window.blockedScript"));
  EXPECT_EQ(0, blocked_requests_.load());
  EXPECT_EQ(1, allowed_requests_.load());
  EXPECT_EQ(1, exception_requests_.load());
  EXPECT_EQ("blocked", content::EvalJs(contents(),
                                       "fetch('/blocked-fetch').then("
                                       "() => 'allowed', () => 'blocked')"));
  EXPECT_EQ(0, blocked_requests_.load());
}

IN_PROC_BROWSER_TEST_F(NativeAdblockBrowserTest, RechecksRedirectDestination) {
  ASSERT_TRUE(ui_test_utils::NavigateToURL(
      browser(), embedded_test_server()->GetURL("/page")));
  EXPECT_EQ("blocked", content::EvalJs(contents(),
                                       "fetch('/redirect').then("
                                       "() => 'allowed', () => 'blocked')"));
  EXPECT_EQ(1, redirect_requests_.load());
  EXPECT_EQ(0, blocked_requests_.load());
}

IN_PROC_BROWSER_TEST_F(NativeAdblockBrowserTest, BlocksBeaconBeforeNetwork) {
  ASSERT_TRUE(ui_test_utils::NavigateToURL(
      browser(), embedded_test_server()->GetURL("/page")));
  EXPECT_EQ(false, content::EvalJs(
                       contents(),
                       "navigator.sendBeacon('/blocked-beacon', 'payload')"));
  EXPECT_EQ(true,
            content::EvalJs(contents(),
                            "navigator.sendBeacon('/allowed.js', 'payload')"));
  EXPECT_EQ(0, blocked_requests_.load());
}

IN_PROC_BROWSER_TEST_F(NativeAdblockBrowserTest,
                       HonorsMethodSpecificExceptionBeforeNetwork) {
  ASSERT_TRUE(ui_test_utils::NavigateToURL(
      browser(), embedded_test_server()->GetURL("/page")));
  EXPECT_EQ("blocked", content::EvalJs(contents(),
                                       "fetch('/method-target').then("
                                       "() => 'allowed', () => 'blocked')"));
  EXPECT_EQ("allowed",
            content::EvalJs(contents(),
                            "fetch('/method-target', {method: 'POST'}).then("
                            "() => 'allowed', () => 'blocked')"));
  EXPECT_EQ(1, method_requests_.load());
}

IN_PROC_BROWSER_TEST_F(NativeAdblockBrowserTest,
                       RecoversAfterEngineDisconnect) {
  ASSERT_TRUE(ui_test_utils::NavigateToURL(
      browser(), embedded_test_server()->GetURL("/page")));
  auto* service = AdblockService::Get(GetProfile(), GetProfile()->GetPrefs());
  const auto generation = service->generation();
  service->DisconnectEngineForTesting();
  EXPECT_EQ("blocked", content::EvalJs(contents(),
                                       "fetch('/redirect').then("
                                       "() => 'allowed', () => 'blocked')"));
  EXPECT_GT(service->generation(), generation);
  EXPECT_EQ(0, blocked_requests_.load());
}

IN_PROC_BROWSER_TEST_F(NativeAdblockBrowserTest, UpdatesActiveDocumentRules) {
  ASSERT_TRUE(ui_test_utils::NavigateToURL(
      browser(), embedded_test_server()->GetURL("/page")));
  auto* service = AdblockService::Get(GetProfile(), GetProfile()->GetPrefs());
  base::test::TestFuture<void> ready;
  service->SetRulesForTesting("||never.invalid^", ready.GetCallback());
  ASSERT_TRUE(ready.Wait());
  EXPECT_EQ("allowed", content::EvalJs(contents(), R"(
      new Promise(resolve => {
        const retry = () => {
          fetch('/blocked-fetch').then(() => {
            resolve('allowed');
          }, () => setTimeout(retry, 200));
        };
        retry();
      })
  )"));
  EXPECT_EQ(1, blocked_requests_.load());
  EXPECT_EQ("block",
            content::EvalJs(contents(), "getComputedStyle(ad).display"));
}

IN_PROC_BROWSER_TEST_F(NativeAdblockBrowserTest, BlocksDedicatedWorkerFetch) {
  ASSERT_TRUE(ui_test_utils::NavigateToURL(
      browser(), embedded_test_server()->GetURL("/page")));
  EXPECT_EQ("blocked",
            content::EvalJs(contents(),
                            "new Promise(resolve => {"
                            " const worker = new Worker('/worker.js');"
                            " worker.onmessage = e => {"
                            "   worker.terminate(); resolve(e.data); }; })"));
  EXPECT_EQ(0, blocked_requests_.load());
}

IN_PROC_BROWSER_TEST_F(NativeAdblockBrowserTest,
                       AppliesDomainAndDynamicGenericCosmetics) {
  ASSERT_TRUE(ui_test_utils::NavigateToURL(
      browser(), embedded_test_server()->GetURL("/page")));
  EXPECT_EQ("none",
            content::EvalJs(contents(), "getComputedStyle(ad).display"));
  EXPECT_EQ("none", content::EvalJs(contents(), R"(
      new Promise(resolve => {
        const element = document.createElement('div');
        element.className = 'advertisement';
        document.body.appendChild(element);
        const timer = setInterval(() => {
          const display = getComputedStyle(element).display;
          if (display === 'none') {
            clearInterval(timer); resolve(display);
          }
        }, 100);
      })
  )"));
}

IN_PROC_BROWSER_TEST_F(NativeAdblockBrowserTest,
                       FiltersSandboxedHttpDocuments) {
  ASSERT_TRUE(ui_test_utils::NavigateToURL(
      browser(), embedded_test_server()->GetURL("/sandbox-page")));
  auto* child = content::ChildFrameAt(contents()->GetPrimaryMainFrame(), 0);
  ASSERT_TRUE(child);
  EXPECT_EQ("none", content::EvalJs(child, "getComputedStyle(ad).display"));
  EXPECT_EQ(true, content::EvalJs(child, "window.allowedScript"));
  EXPECT_EQ(0, blocked_requests_.load());
}

IN_PROC_BROWSER_TEST_F(NativeAdblockBrowserTest,
                       FiltersInheritedInitialDocuments) {
  ASSERT_TRUE(ui_test_utils::NavigateToURL(
      browser(), embedded_test_server()->GetURL("/page")));
  content::WebContentsAddedObserver added;
  ASSERT_TRUE(content::ExecJs(contents(), "window.open()"));
  auto* popup = added.GetWebContents();
  ASSERT_TRUE(popup);
  EXPECT_EQ("blocked",
            content::EvalJs(
                popup, content::JsReplace(
                           "fetch($1).then(() => 'allowed',"
                           " () => 'blocked')",
                           embedded_test_server()->GetURL("/blocked-fetch"))));
  EXPECT_EQ(0, blocked_requests_.load());
  EXPECT_EQ("none", content::EvalJs(popup, R"(
      new Promise(resolve => {
        const element = document.createElement('div');
        element.className = 'sponsor';
        document.body.appendChild(element);
        const timer = setInterval(() => {
          const display = getComputedStyle(element).display;
          if (display === 'none') {
            clearInterval(timer); resolve(display);
          }
        }, 100);
      })
  )"));
}

IN_PROC_BROWSER_TEST_F(NativeAdblockBrowserTest,
                       OriginAllowlistDisablesBlocking) {
  GetProfile()->GetPrefs()->SetList(
      kAllowedSitesPref,
      base::ListValue().Append(embedded_test_server()
                                   ->GetURL("/")
                                   .DeprecatedGetOriginAsURL()
                                   .spec()));
  ASSERT_TRUE(ui_test_utils::NavigateToURL(
      browser(), embedded_test_server()->GetURL("/page")));
  EXPECT_EQ(true, content::EvalJs(contents(), "window.blockedScript"));
  EXPECT_EQ(1, blocked_requests_.load());
  EXPECT_EQ("block",
            content::EvalJs(contents(), "getComputedStyle(ad).display"));
}

IN_PROC_BROWSER_TEST_F(NativeAdblockBrowserTest,
                       DisabledPreferenceAllowsRequests) {
  GetProfile()->GetPrefs()->SetBoolean(kEnabledPref, false);
  ASSERT_TRUE(ui_test_utils::NavigateToURL(
      browser(), embedded_test_server()->GetURL("/page")));
  EXPECT_EQ(true, content::EvalJs(contents(), "window.blockedScript"));
  EXPECT_EQ(1, blocked_requests_.load());
}

class NativeAdblockDisabledBrowserTest : public NativeAdblockBrowserTest {
 public:
  NativeAdblockDisabledBrowserTest() {
    features_.InitAndDisableFeature(kNativeAdblock);
  }

 private:
  base::test::ScopedFeatureList features_;
};

IN_PROC_BROWSER_TEST_F(NativeAdblockDisabledBrowserTest,
                       DisabledFeatureAllowsRequests) {
  ASSERT_TRUE(ui_test_utils::NavigateToURL(
      browser(), embedded_test_server()->GetURL("/page")));
  EXPECT_EQ(true, content::EvalJs(contents(), "window.blockedScript"));
  EXPECT_EQ(1, blocked_requests_.load());
}

}  // namespace native_adblock
