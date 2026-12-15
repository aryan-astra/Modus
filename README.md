<div align="center">

<h1>
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="assets/modus-readme-banner.webp">
    <img src="assets/modus-readme-banner.gif" width="900" alt="Modus">
  </picture>
</h1>

<p><strong>See which model replied. Keep your chats organized. Take your work with you.</strong></p>

<p>
  <a href="https://github.com/aryan-astra/Modus/releases/latest"><img alt="Latest Modus release" src="https://img.shields.io/github/v/release/aryan-astra/Modus?style=flat-square&amp;label=release&amp;color=5163a8"></a>
  <a href="https://github.com/aryan-astra/Modus/releases"><img alt="Total GitHub release downloads" src="https://img.shields.io/github/downloads/aryan-astra/Modus/total?style=flat-square&amp;label=release%20downloads&amp;color=416b61"></a>
  <a href="https://github.com/aryan-astra/Modus/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/aryan-astra/Modus?style=flat-square&amp;label=stars&amp;color=96703c"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-606670?style=flat-square"></a>
</p>

<p><a href="https://github.com/aryan-astra/Modus/releases/latest"><strong>Download latest release</strong></a> · <a href="#install">Install</a> · <a href="#features">Features</a> · <a href="#export-your-chats">Export</a> · <a href="#updates">Updates</a> · <a href="https://meetmodus.pages.dev">Take the tour</a></p>

</div>

Modus adds tools directly to ChatGPT. Open **Activity** to inspect a reply, select conversations in the sidebar to manage them together, or save a copy to your device.

[Installation guide](https://meetmodus.pages.dev/docs) · [Privacy policy](https://meetmodus.pages.dev/privacy) · [Website source](https://github.com/aryan-astra/Modus-Web)

## Install

1. Open the [latest GitHub release](https://github.com/aryan-astra/Modus/releases/latest) and download the `modus-v*.zip` file under **Assets**.
2. Unzip it. Open `chrome://extensions` in Chrome or `edge://extensions` in Edge and turn on **Developer mode**.
3. Click **Load unpacked** and choose the extracted folder containing `manifest.json`.
4. Open or refresh [ChatGPT](https://chatgpt.com). Open Modus from the browser toolbar to change its settings.

## Updates

Modus checks GitHub Releases automatically. When a newer stable build is available, the toolbar icon shows a **NEW** badge and the Modus popup shows **Update available** with the new version. Select **View release** to read the release notes and download the ZIP.

To install it, extract the new ZIP into the same extension folder, choose **Reload** on the Modus extension card, then refresh your ChatGPT tabs.

## Features

| Feature | What you can do |
| --- | --- |
| **Response model** | See which model ChatGPT reports for the current reply. Activity finds room beside native controls as the toolbar changes. |
| **Context usage and limits** | Open **Chat Activity** in ChatGPT to see reported token counts and feature quotas. **Context warning** alerts at 90% when ChatGPT provides both input tokens and the context window size. |
| **Inline rename** | Use the pencil beside a chat title, then press Enter or click away to save through ChatGPT’s rename control. |
| **Sidebar shortcuts** | Keep available tools such as Images, Tasks, Library, Apps, and Explore in a compact icon strip. |
| **Chat selection** | Hover a chat or focus its checkbox with the keyboard. Select chats from Pinned, Projects, and Recents to export, archive, or delete in bulk. Bulk Delete preserves uploaded and generated files. |
| **Group by date** | Give chats collapsible date headings when ChatGPT supplies timestamps. Enabled by default. |
| **Long-chat rendering** | Let the browser defer layout and paint for older turns outside the viewport. ChatGPT can still keep the conversation in memory. |
| **Save transcripts** | Opt in to keep local copies of opened chats for later export. |

Activity updates from ChatGPT’s JSON responses and streaming reply events. Available metadata varies by account, feature, and conversation. Token counts and model names appear when ChatGPT reports them.

## Export your chats

Open **Activity → Export chat** to export the current chat. To export one or more chats from the sidebar, select their checkboxes and choose **Export**. Modus loads unopened chats one at a time in temporary background tabs and closes those tabs when finished. Your current chat stays open. Modus retries a stalled page once. You can cancel before the file is created. **Save transcripts** can stay off.

| Format | Best for |
| --- | --- |
| **Markdown** `.md` | Notes that retain headings, lists, and code blocks |
| **Plain text** `.txt` | Reading in any text editor |
| **JSON** `.json` | Structured messages with their roles |
| **PDF** via print | Formatted pages with a first-page preview |
| **Context package** `.txt` | Carrying one conversation into another AI tool |

For **PDF**, choose **Digest** for compact notes, **Folio** for longer reading, or **Blueprint** for numbered turns. Preview the first page in color or **Black and white**. If you selected several chats, save them together or as separate PDFs.

Exports include the messages ChatGPT loads in each page. Long conversations may have older messages outside the loaded page. If a chat cannot load, Modus offers a saved transcript when one is available and asks before using it. The context package is available for one chat at a time.

## Privacy

Modus reads metadata from responses already loaded by ChatGPT and processes it in your browser. Settings are stored locally, and saving transcripts is optional and off by default. A sidebar export opens the selected ChatGPT pages through your existing sign-in. Modus passes the text between extension components locally. Rename, archive, and delete use ChatGPT’s own controls.

The update checker reads the public release listing on GitHub without sending chat data or signing in. Modus has no backend or analytics.

## Develop locally

Use Node.js 24, the version used by release CI.

```sh
npm ci
npm run build
npm test
```

Edit `src/`, then run the build to regenerate `content.js` and `net-sniffer.js`. Load the repository folder as an unpacked extension to try the changes.

The badges refresh automatically. The download count covers assets attached to GitHub Releases and includes repeat downloads.

[Sponsor on GitHub](https://github.com/sponsors/aryan-astra) · [🌸 Buy me a blossom](https://buymeacoffee.com/ryanlovescaffeine)

[Releases](https://github.com/aryan-astra/Modus/releases) · [Issues](https://github.com/aryan-astra/Modus/issues) · [MIT License](LICENSE)
