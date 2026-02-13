# opencode-librarian

Standalone OpenCode plugin that provides only:
- `librarian` subagent
- `github_reader` tool (restricted to `librarian`)

This is extracted from `opencook` so you can use your hardened librarian independently (including overriding `oh-my-opencode` librarian behavior by final config merge order).

## Install

```bash
bun install
bun run build
```

## Use in OpenCode

Add this plugin to your OpenCode config:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": [
    "/absolute/path/to/opencode-librarian"
  ]
}
```

## What it registers

- Tool: `github_reader`
- Agent: `librarian`

If another plugin also registers `librarian`, the final merged config/order determines which one wins.

## Environment

`github_reader` reads GitHub auth from:
- `OPENCOOK_GITHUB_TOKEN`

This token is optional for public repos, but recommended for higher rate limits and required for private repo access.

### Token placement

Set it in your shell environment before running OpenCode.

Temporary (current terminal only):
```bash
export OPENCOOK_GITHUB_TOKEN="ghp_xxx"
```

Persistent (recommended): add to your shell rc file (`~/.bashrc` / `~/.zshrc`), then reload shell.
```bash
export OPENCOOK_GITHUB_TOKEN="ghp_xxx"
```

Quick check:
```bash
echo ${OPENCOOK_GITHUB_TOKEN:+OPENCOOK_GITHUB_TOKEN is set}
```

Never commit tokens into git or hardcode them in plugin source.

## Development

```bash
bun run typecheck
bun run build
```

## License

MIT
