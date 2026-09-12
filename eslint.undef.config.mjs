// Focused lint: catch identifiers that are referenced but never defined in the Extension source.
//
// The project's main eslint config runs through typescript-eslint, which turns `no-undef` OFF (it
// relies on the type checker instead) - so a deleted helper still referenced by its callers linted
// clean and only failed at runtime, inside a catch that reported a generic message. That is exactly
// how `reviveFlowTabIfNeeded is not defined` shipped in two Extension builds.
import globals from "globals";

export default [
  {
    files: ["Main Extension/src/**/*.js", "Support Extension/src/**/*.js"],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: {
        ...globals.browser,
        ...globals.serviceworker,
        chrome: "readonly",
        grecaptcha: "readonly",
      },
    },
    rules: { "no-undef": "error" },
  },
];
