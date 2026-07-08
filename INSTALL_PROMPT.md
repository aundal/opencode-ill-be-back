# Install with an LLM

Paste the prompt below into OpenCode (or any coding agent with file + shell
access). It will download the plugin and wire up your config automatically.

---

```
Install the OpenCode plugin "ill-be-back" from https://github.com/aundal/opencode-ill-be-back for the current user. Do all of the following, then stop and tell me to restart OpenCode.

1. Determine the global OpenCode config directory:
   - macOS/Linux: ~/.config/opencode
   - Windows: %USERPROFILE%\.config\opencode
   Create it and a "plugins" subfolder if missing.

2. Download these two files from the repo's main branch and save them into the plugins folder, keeping the same filenames:
   - https://raw.githubusercontent.com/aundal/opencode-ill-be-back/main/src/ill-be-back.ts   -> <config>/plugins/ill-be-back.ts
   - https://raw.githubusercontent.com/aundal/opencode-ill-be-back/main/src/ill-be-back.tsx  -> <config>/plugins/ill-be-back.tsx

3. Ensure <config>/package.json exists and contains these dependencies (merge, do not clobber existing ones):
   {
     "dependencies": {
       "@opencode-ai/plugin": "1.4.7",
       "@opentui/core": "0.4.0",
       "@opentui/solid": "0.4.0",
       "solid-js": "1.9.13"
     }
   }

4. Ensure <config>/opencode.json has "$schema": "https://opencode.ai/config.json" and a "plugin" array that includes "./plugins/ill-be-back.ts". Preserve every other existing field and plugin entry. Do not add duplicates.

5. Ensure <config>/tui.json has "$schema": "https://opencode.ai/tui.json" and a "plugin" array that includes "./plugins/ill-be-back.tsx". Preserve every other existing field and plugin entry. Do not add duplicates.

6. Validate that both JSON files still parse as valid JSON.

7. Print a summary of the files you created or changed, then tell me to fully quit and restart OpenCode. After restart I can run /illbeback to arm keep-alive mode.

Rules: never overwrite unrelated config keys, never delete existing plugin entries, and if a file already contains the entry, leave it as is.
```

---

After the agent finishes, quit and restart OpenCode, then run `/illbeback`.
