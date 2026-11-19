import js from "@eslint/js";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";

export default tseslint.config(
  { ignores: ["**/node_modules/**", "**/dist/**", "**/playwright-report/**", "**/test-results/**", "data/**", "captures/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  { languageOptions: { globals: { ...globals.node } } },
  // Fake-server tests build untyped JSON fixtures on purpose; `any` there is the lightest honest typing.
  { files: ["packages/daemon/test/**/*.ts"], rules: { "@typescript-eslint/no-explicit-any": "off" } },
  { files: ["packages/ui/**/*.{ts,tsx}"], languageOptions: { globals: { ...globals.browser } }, plugins: { "react-hooks": reactHooks }, rules: { ...reactHooks.configs.recommended.rules } },
);
