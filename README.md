# Prabhakar's Work

A task list for your phone, in priority order, with a status for each task (not started, in progress, done), the people to talk to, and notes that help get it done.

The list lives in a GitHub repository you choose, encrypted. This repo holds only the app, never anyone's tasks.

## How to use

### Every day

1. Open the app and touch the fingerprint sensor.
2. Tap **Due date** to see what is due first, or **Priority** to see P1, P2, P3 in order.
3. Tap **Overdue** or **Due in 7 days** to see only what is urgent.
4. Open the top task. Read **Talk to** and **Helps to know**.
5. Do the work. Tap **In progress** while you are on it, **Done** when it is finished.
6. When you are ready, tap **Review** at the bottom. Check the list of changes.
7. Tap **Save to GitHub**. Nothing is saved until you do.

```mermaid
flowchart TD
    A[Open app] --> B[Fingerprint]
    B --> C{What to see?}
    C -->|What is due first| D[Sort: Due date]
    C -->|What matters most| E[Sort: Priority P1, P2, P3]
    C -->|Only urgent| F[Filter: Overdue or Due in 7 days]
    D --> G[Open the top task]
    E --> G
    F --> G
    G --> H[Read Talk to and Helps to know]
    H --> I[Set In progress]
    I --> J[Do the work]
    J --> K[Set Done]
    K --> L{More today?}
    L -->|Yes| G
    L -->|No| M[Review the changes]
    M --> N{Changes right?}
    N -->|Yes| O[Save to GitHub]
    N -->|No| P[Undo or edit] --> M
```

### When new work comes in (an email, a meeting, a request)

1. Decide if it is a real task for you. If it only involves money, the task is "hand it to finance".
2. Tap **+**. Write the task as an action: "Ask …", "Send …", "File …".
3. Set its priority (its place in the list) and a due date if there is one.
4. Under **Talk to**, one person per line with why. Under **Helps to know**, links and context.
5. Add the GitHub issue number if there is one.
6. **Review**, then **Save to GitHub**.

```mermaid
flowchart TD
    A[Email, meeting or request] --> B{Is it work for me?}
    B -->|No| Z[Pass it to its owner]
    B -->|Only money| F[Task: hand it to finance]
    B -->|Yes| C[Tap +]
    F --> C
    C --> D[Title as an action]
    D --> E[Priority and due date]
    E --> G[Talk to and Helps to know]
    G --> H[GitHub issue number, if any]
    H --> I[Review]
    I --> J[Save to GitHub]
```

### When something technical comes up

```mermaid
flowchart TD
    A{What happened?} -->|Token expired: GitHub did not accept the token| B[Make a new classic token on GitHub, scope repo]
    B --> C[App: Settings, GitHub token, paste, Change token]
    A -->|New phone| D[Install the app, Connect with repo and a token]
    D --> E[Unlock with the recovery phrase]
    E --> F[Add this phone's fingerprint]
    A -->|Phone lost or stolen| G[Delete the token on GitHub at once]
    G --> D
    A -->|List changed on GitHub| H[Tap refresh, then redo your change]
    A -->|Fingerprint fails| I[Lost your fingerprint key? Use the recovery phrase]
    A -->|App looks old after an update| J[Close it from recent apps and open again]
```

Rules that never change:

- Write the recovery phrase on paper. Never screenshot it or send it.
- Never put the token anywhere but the app.
- No figures, rates or bank details in tasks: write "hand to finance" instead.

## How the encryption works

- The list is encrypted on the phone with a random AES-256-GCM key before it is sent to GitHub. GitHub, and anyone who can read the repository, sees only ciphertext.
- That key is stored only in wrapped (encrypted) form, and opens in two ways:
  - a passkey on the phone, through the WebAuthn PRF extension: the phone releases it only after a fingerprint, face or screen-lock check;
  - a recovery phrase shown once when the list is created. Write it on paper.
- The GitHub token is kept on the phone, encrypted with the same key.
- The app locks the moment you leave it. Unsaved changes are kept on the phone, encrypted. Nothing leaves the phone except the encrypted file, sent to api.github.com.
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
