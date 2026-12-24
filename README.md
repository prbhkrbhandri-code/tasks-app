# Prabhakar's Work

A task list for your phone, in priority order, with a status for each task (not started, in progress, done), the people to talk to, and notes that help get it done.

The list lives in a GitHub repository you choose, encrypted. This repo holds only the app, never anyone's tasks.

## How the encryption works

- The list is encrypted on the phone with a random AES-256-GCM key before it is sent to GitHub. GitHub, and anyone who can read the repository, sees only ciphertext.
- That key is stored only in wrapped (encrypted) form, and opens in two ways:
  - a passkey on the phone, through the WebAuthn PRF extension: the phone releases it only after a fingerprint, face or screen-lock check;
  - a recovery phrase shown once when the list is created. Write it on paper.
- The GitHub token is kept on the phone, encrypted with the same key.
- The app locks after a minute in the background. Nothing leaves the phone except the encrypted file, sent to api.github.com.
- Lose both the passkey and the recovery phrase and the list cannot be opened by anyone.

## Install on Android

1. Open the app's GitHub Pages address in Chrome.
2. Menu, then Add to Home screen (or Install app).
3. Connect: repository (`owner/repo`), branch, file path, and a fine-grained GitHub token with Contents read and write on that repository only.
4. First time: import a tasks file or start empty, set up the fingerprint, write down the recovery phrase.

Passkeys with PRF need a current Chrome and Google Password Manager (or another provider that supports PRF).

## Task file format (before encryption)

```json
{"tasks": [{"id": "t01", "title": "…", "status": "not started", "due": "2027-01-08",
  "issues": [12], "people": ["Name: why"], "help": ["context or a link"]}]}
```

## Files

`index.html`, `app.js` (screens and GitHub), `crypto.js` (encryption), `app.css`, `sw.js` (offline), `manifest.webmanifest`. No build step and no dependencies.
