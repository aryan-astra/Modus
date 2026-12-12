# Testing Modus

Use Node.js 24 and run `npm ci` once. Run `npm test` to verify the checked-in bundles and run the Node tests.
After editing `src/`, run `npm run build` and repeat the tests. Commit the updated bundles alongside the source.

The tests simulate ChatGPT pages, extension storage and network responses. They do not sign in or change your chats.

## Check the unpacked extension

1. Reload the extension, refresh ChatGPT and open the toolbar popup. Switch between Activity and Workspace with the arrow keys. Change a setting and reopen the popup to check it persisted.
2. In a disposable chat, send a short prompt. Open Chat Activity. Check the model and only expect a percentage if input tokens and window size are available.
3. Switch to a fresh chat and check the previous reply disappears. Repeat in Temporary Chat.
4. Resize the window. Check that Activity clears native controls and that the sidebar shortcuts still work.
5. Select a sidebar chat with the keyboard. Open Export, press Escape and check focus returns. Export a chat containing a code block as Markdown and check its contents.
6. Rename a disposable chat and reload it to verify the title. Test archive and delete only on disposable chats you intend to remove.
