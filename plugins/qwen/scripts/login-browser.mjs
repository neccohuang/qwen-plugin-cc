#!/usr/bin/env node
// @ts-check
// Detached owner of one login window (see src/web/login-browser.mjs).
//   node login-browser.mjs <state-dir>
import { runLoginBrowser } from "../src/web/login-browser.mjs";
import { removeProfile } from "../src/web/chrome.mjs";

runLoginBrowser(process.argv[2]).catch(() => {
  removeProfile(process.argv[2]);
  process.exit(1);
});
