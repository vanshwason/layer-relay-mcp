<div align="center">

<img src="docs/assets/hero.svg" width="100%" alt="Describe the edit. Watch it happen. A typed request becomes four tool calls: select, content_aware_fill, adjust, export_image.">

# Layer Relay

**MCP server and plug-in for Adobe Photoshop.**<br>
Let Claude or any other AI assistant control and automate the Photoshop on your own computer.<br>
31 checked tools, one undo step per edit, nothing sent anywhere.

![Windows and macOS](https://img.shields.io/badge/Windows%20%7C%20macOS-171c36?style=flat-square)
![Node 18+](https://img.shields.io/badge/Node-18%2B-171c36?style=flat-square)
![No dependencies](https://img.shields.io/badge/dependencies-0-171c36?style=flat-square)
![MIT licence](https://img.shields.io/badge/licence-MIT-171c36?style=flat-square)

[Quick start](#quick-start) · [Tools](#tools) · [How it works](#how-it-works) · [Safety](#safety)

</div>

> [!NOTE]
> Independent project. Not made, endorsed or supported by Adobe or Anthropic. See [Trademarks](#trademarks).

## Quick start

You need [Node.js](https://nodejs.org) 18 or later, Adobe Photoshop 25.0 or later (tested on 28.x), and any assistant that speaks the [Model Context Protocol](https://modelcontextprotocol.io), such as Claude Code or Claude Desktop.

```bash
git clone https://github.com/vanshwason/layer-relay-mcp
cd layer-relay-mcp
node setup.mjs    # makes this computer's own secrets and installs the plugin (no admin rights)
node test.mjs     # optional self-check, with Photoshop closed
```

Then add the server to your assistant. With Claude Code:

```bash
claude mcp add --scope user layer-relay -- node /full/path/to/layer-relay-mcp/server.mjs
```

<details>
<summary>Any other MCP client</summary>

```json
{
  "mcpServers": {
    "layer-relay": { "command": "node", "args": ["/full/path/to/layer-relay-mcp/server.mjs"] }
  }
}
```

</details>

Restart Photoshop once so it loads the plugin, then ask for something:

> Open `C:\Pictures\street.jpg`, remove the lamp post, warm the colours a little and export it as a PNG next to the original.

If Photoshop is closed, the first tool call starts it.

## Tools

| Group | Tools |
|---|---|
| **Look** | `photoshop_status` `list_documents` `get_layers` `list_fonts` `preview` |
| **Documents** | `create_document` `open_document` `close_document` `save_psd` `export_image` |
| **Layers** | `add_layer` `edit_layer` `arrange_layer` `duplicate_layer` `delete_layer` `transform_layer` `place_image` |
| **Text** | `add_text` `edit_text` |
| **Paint** | `fill` `content_aware_fill` `draw_shape` |
| **Whole image** | `resize_image` `resize_canvas` `crop` `rotate_canvas` |
| **Colour and filters** | `adjust` (brightness, levels, curves, hue) `apply_filter` (blurs, sharpen, high pass) |
| **Select, undo, quit** | `select` `undo` `quit_photoshop` |

Documents and layers are named by id or exact name; leave them out to use the active document and the selected layer.

## How it works

<img src="docs/assets/flow.svg" width="100%" alt="AI assistant, then server.mjs over stdio, then the Layer Relay plug-in over HTTP on 127.0.0.1, then Photoshop through its UXP API">

- **`server.mjs`** is the MCP server: one file, no dependencies. It checks every input before anything reaches Photoshop.
- **`plugin/`** is a small UXP plug-in that shows up in Photoshop as **Layer Relay**. It loads when Photoshop starts, asks the server for work, and runs only the fixed operations written in `plugin/main.js`.
- The two talk over `127.0.0.1:47614`, and only while a tool is in use. The port closes after 5 minutes without one.

## Safety

- **No script execution.** There is no "run this code" tool: no `eval`, no JSX, no raw batchPlay passthrough.
- **Your files stay yours.** Full local paths only, allowed file types only, and nothing is ever overwritten or deleted on disk.
- **Local only.** No telemetry, no update checks, no cloud features. The plugin contacts `127.0.0.1` and nothing else.
- **Two secrets.** The plugin and the server each prove themselves with a random token made by `setup.mjs`, so a web page or another program cannot drive Photoshop.
- **Undoable.** Every edit is one step in the History panel, named `MCP: ...`. A step that fails half-way is rolled back.
- **Checked results.** An edit must leave a new History step and a saved file must exist on disk, or the tool reports an error.

<details>
<summary>Good to know</summary>

- **macOS:** the same files and steps work on a Mac (paths like `/Users/you/Pictures/a.png`). The Mac code paths were checked on Windows with macOS simulated and have not yet been run on a real Mac. Reports are welcome.
- **Where the plugin goes:** `setup.mjs` copies it to `Adobe/UXP/Plugins/External` in your user profile (`%APPDATA%` on Windows, `~/Library/Application Support` on a Mac). Photoshop loads that folder at startup, although Adobe doesn't document it. If the plugin isn't listed under **Plugins**, double-click `dist/layer-relay.ccx` to install it through the Creative Cloud app instead.
- **Popups block commands.** While Photoshop shows a first-run card or any dialog, it ignores commands and the tools say so. Close the popup and try again.
- **Why the plugin's manifest says `"domains": "all"`:** UXP rejects an IP address with a port in that list. The address is hard-coded in `plugin/main.js` instead.
- **Without a chat:** `node call.mjs '[{"tool":"photoshop_status"}]'` runs tools from a terminal.
- **Over SSH to a Windows PC:** the server starts and closes Photoshop in the signed-in desktop through a one-off scheduled task, which it deletes right away.
- **Keep Photoshop open:** if the server started Photoshop, it closes it after 5 idle minutes unless something is unsaved. Set `LAYER_RELAY_NO_AUTO_QUIT=1` to stop that.
- **Remove:** delete the `local.layer-relay_*` folder from the plugins folder above, then `claude mcp remove layer-relay -s user`.

</details>

For Adobe Premiere Pro, see the sister project [Sequence Relay](https://github.com/vanshwason/sequence-relay-mcp).

## Trademarks

Adobe and Photoshop are either registered trademarks or trademarks of Adobe in the United States and/or other countries. Claude and Anthropic are trademarks of Anthropic, PBC. All other names belong to their owners.

Layer Relay is an independent project. It is not affiliated with, endorsed by or sponsored by Adobe or Anthropic, and it contains none of their code, logos or artwork. Their names appear here only to say what it works with. You need your own licensed copy of Adobe Photoshop.

## Licence

[MIT](LICENSE)
