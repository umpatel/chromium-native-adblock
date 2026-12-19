// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

use adblock::{lists::ParseOptions, request::Request, Engine, FilterSet};
use std::collections::BTreeSet;

#[cxx::bridge(namespace = "native_adblock")]
mod ffi {
    extern "Rust" {
        type NativeEngine;
        fn new_engine(rules: &str) -> Box<NativeEngine>;
        fn blocked(
            self: &NativeEngine,
            url: &str,
            host: &str,
            source_host: &str,
            request_type: &str,
            third_party: bool,
            method: &str,
        ) -> bool;
        fn serialize(self: &NativeEngine) -> Vec<u8>;
        fn deserialize(self: &mut NativeEngine, data: &[u8]) -> bool;
        fn cosmetic_selectors(
            self: &NativeEngine,
            url: &str,
            classes: &Vec<String>,
            ids: &Vec<String>,
        ) -> Vec<String>;
    }

    unsafe extern "C++" {
        include!("components/native_adblock/domain_resolver.h");
        #[cxx_name = "RegistrableDomain"]
        fn registrable_domain(host: &CxxString) -> UniquePtr<CxxString>;
        #[cxx_name = "IsPublicSuffix"]
        fn is_public_suffix(host: &CxxString) -> bool;
    }
}

pub struct NativeEngine(Engine);

struct DomainResolver;

impl adblock::url_parser::ResolvesDomain for DomainResolver {
    fn is_public_suffix(&self, host: &str) -> bool {
        cxx::let_cxx_string!(host_string = host);
        ffi::is_public_suffix(&host_string)
    }
    fn get_host_domain(&self, host: &str) -> (usize, usize) {
        cxx::let_cxx_string!(host_string = host);
        let domain = ffi::registrable_domain(&host_string);
        let domain = domain.to_string_lossy();
        if domain.is_empty() {
            return (0, host.len());
        }
        let start = host.len().saturating_sub(domain.len());
        (start, host.len())
    }
}

pub fn new_engine(rules: &str) -> Box<NativeEngine> {
    let _ = adblock::url_parser::set_domain_resolver(Box::new(DomainResolver));
    let mut filters = FilterSet::new(false);
    filters.add_filter_list(rules.to_owned(), ParseOptions::default());
    Box::new(NativeEngine(Engine::new_with_filter_set(filters)))
}

impl NativeEngine {
    fn blocked(
        &self,
        url: &str,
        host: &str,
        source_host: &str,
        request_type: &str,
        third_party: bool,
        method: &str,
    ) -> bool {
        if url.len() > 64 * 1024 {
            return false;
        }
        let request = Request::preparsed(url, host, source_host, request_type, third_party, method);
        let result = self.0.check_network_request(&request);
        result.should_block()
    }

    fn serialize(&self) -> Vec<u8> {
        self.0.serialize()
    }

    fn deserialize(&mut self, data: &[u8]) -> bool {
        self.0.deserialize(data).is_ok()
    }

    fn cosmetic_selectors(
        &self,
        url: &str,
        classes: &Vec<String>,
        ids: &Vec<String>,
    ) -> Vec<String> {
        let resources = self.0.url_cosmetic_resources(url);
        let mut selectors: BTreeSet<String> = resources.hide_selectors.into_iter().collect();
        if !resources.generichide {
            selectors.extend(self.0.hidden_class_id_selectors(classes, ids, &resources.exceptions));
        }
        selectors.into_iter().take(4096).collect()
    }
}
