import { afterEach, expect, it, vi } from "vitest";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import * as jsxDevRuntime from "react/jsx-dev-runtime";
import { installPluginSdk } from "./runtime";
import * as sdk from "./index";

afterEach(() => vi.unstubAllGlobals());

it("installs the initialized app SDK and shared React runtimes for disk plugins", () => {
  const namespaces = {
    __CODEMUX_SDK__: sdk,
    __CODEMUX_REACT__: React,
    __CODEMUX_REACT_JSX__: jsxRuntime,
    __CODEMUX_REACT_JSX_DEV__: jsxDevRuntime,
  };
  for (const key of Object.keys(namespaces)) vi.stubGlobal(key, undefined);

  installPluginSdk();

  for (const [key, expected] of Object.entries(namespaces)) {
    expect(Reflect.get(globalThis, key)).toBe(expected);
  }
  expect(sdk.definePlugin).toBeTypeOf("function");
  expect(sdk.host).toBeDefined();
});
