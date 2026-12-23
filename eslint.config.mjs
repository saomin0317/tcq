import globals from "globals";

export default [
  {
    ignores: ["node_modules/**", ".wrangler/**", "src-tauri/target/**", "dist/**"]
  },
  {
    files: ["public/**/*.mjs"],
    ignores: ["public/sdk/**"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: {
        ...globals.browser
      }
    },
    rules: {
      "no-undef": "error"
    }
  },
  {
    files: ["public/sw.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "script",
      globals: {
        ...globals.serviceworker
      }
    },
    rules: {
      "no-undef": "error"
    }
  },
  {
    files: ["src/**/*.mjs"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: {
        ...globals.worker,
        WebSocketPair: "readonly",
        WebSocketRequestResponsePair: "readonly"
      }
    },
    rules: {
      "no-undef": "error"
    }
  },
  {
    files: [
      "public/sdk/**/*.mjs",
      "bot/**/*.mjs",
      "workspace/**/*.mjs",
      "scripts/**/*.mjs",
      "tests/**/*.mjs"
    ],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: {
        ...globals.node,
        WebSocket: "readonly"
      }
    },
    rules: {
      "no-undef": "error"
    }
  }
];
