# Privacy Policy — LangWeave Chrome Extension

**Last updated:** December 15, 2026

LangWeave is a passive Hebrew-to-English language learning extension designed with privacy first.

## 1. Data Stored Locally
All user preferences and learning data are stored **locally in your browser** using `chrome.storage.local` and are never sent to the developer:
- CEFR difficulty level, English density percentage, paused sites list, and auto-progression settings.
- Personal vocabulary practice cache (words you clicked or marked as mastered) and local exposure counts.
- Your optional Google Gemini API key (if you choose to enter one).

## 2. Optional AI Context Verification (Gemini API / Gemini Nano)
- **Dictionary / Local Mode (Default):** When no API key is entered, all text processing runs 100% locally in your browser. If your browser supports Chrome's built-in **Gemini Nano**, context verification also runs 100% on-device.
- **Optional Cloud Mode (BYOK):** Only if you explicitly enable AI verification **and** enter your own Google Gemini API key, snippets of the Hebrew text currently visible on the page you are reading are sent directly from your browser to Google's Gemini API (`https://generativelanguage.googleapis.com`) solely to verify context-accurate translations and translate clauses.

## 3. No Tracking, No Analytics, No Third-Party Servers
- LangWeave does **not** operate any backend server.
- LangWeave does **not** collect, sell, or share personal information, browsing history, or analytics with the developer or any third party.
- Input fields (`<input>`, `<textarea>`, `contenteditable`) are strictly ignored and never read or modified.

## 4. Contact
For questions or support, please open an issue in the project repository on GitHub.
