# Goodroot

A local-first personal finance tracker. The static app has no server, account, bank connection, remote database, analytics, tracking, or finance-data upload. Hosting serves only the app files.

## Run it

On Windows, double-click **Start Goodroot.bat**. It opens Goodroot in your browser and starts a small local-only web server using Windows PowerShell; you do not need to run Python or type a command. Keep the minimized Goodroot window open while using the app. Close that window to stop the local server. Double-click the launcher again whenever you want to reopen the app.

The launcher serves the app only at `http://127.0.0.1:8765/` on your own device, requires no administrator access or extra packages, and does not send finance data anywhere. Browser cryptography and IndexedDB require a secure context; opening `index.html` directly as a `file://` URL is not supported. Alternatively, you can serve this folder from `localhost` or an HTTPS static host; for example, `python -m http.server 8000` from this folder. Automatic file recovery is provided by the Windows launcher; on other hosting, data remains in that browser's IndexedDB.

The app shell is cached by a service worker after the first successful visit, so the tracker can work offline after it has loaded once. With the Windows launcher, every encrypted vault save is also automatically written outside the browser profile to `%LOCALAPPDATA%\Goodroot\vault.json`. When you reopen the app, it automatically loads that encrypted file and repopulates IndexedDB if needed—no manual restore step. Keep the launcher running while you use the app. Transactions are encrypted in IndexedDB and in the external file, and held in JavaScript memory only while the vault is unlocked.

## Features

- Manually add, edit, and delete income and expense transactions, with optional comments or extra details saved privately, searchable, and included in CSV exports without cluttering the transaction list.
- Starter categories: Transport (Train, Tube/bus, Taxi, National Express coach, Bike, Others); Food (Own meal, Meal out, Takeaway, Snack, Others); Toiletries (Shampoo, Shower gel, Toothpaste, Deodourant, Tissue, Others); and Utilities (Mobile plan, Laundry, Electricity & gas, Water, Broadband, Others). Lifestyle contains Sports, Gifts, and Travelling, each with an Others subcategory. Income has an Others subcategory. Miscellaneous is the only top-level category that can be assigned directly and cannot contain subcategories. All other parent categories are grouping labels; when adding or editing transactions, choose a leaf subcategory. Add, edit, and delete categories and nested subcategories. Deleting a subcategory moves its transactions and child categories to its parent; deleting a top-level category with content requires choosing a replacement top-level category.
- Set a monthly budget for any category. Parent-category budgets include their subcategories and show progress and alerts at 80% and over the limit.
- View monthly spending, income, and cash flow; search transactions and filter by date range and category.
- Mark an entry as monthly recurring. Future monthly entries are added through the current month, using the same day where possible (or the last day of a shorter month). Stop future repeats from the recurring list.
- Export a CSV for spreadsheets. CSV files are plaintext and are not encrypted.
- Download and restore a complete encrypted JSON backup.
- Amounts are shown and exported in British pounds sterling (GBP).
- In the transaction form, select categories one level at a time; each dropdown only lists the choices inside the section you selected. Parent categories are grouping-only; Miscellaneous and individual leaf categories are assignable.
- Explore monthly income, spending, and cash flow; compare spending with the same point last month, view weekly spending totals and leading categories, and get a spending pace estimate and income-retention insights. Use the month arrows to review previous months.
- Switch between Overview, Spending breakdown, and Budgets. The spending breakdown groups monthly expenses by parent category, with totals, transaction counts, and per-subcategory shares; budgets live on their own page so the overview stays focused.

## Privacy and encryption

On first use, choose a passphrase of at least 12 characters. The app derives a 256-bit AES-GCM key in your browser from that passphrase using PBKDF2-SHA-256, a cryptographically random 16-byte salt, and 600,000 iterations. It encrypts the entire vault before writing it to IndexedDB or the launcher's external file. Each encryption uses a fresh, random 12-byte AES-GCM nonce; authenticated encryption detects tampering. Neither passphrase nor key is saved. There is no plaintext finance data in localStorage or the external file.

The vault is decrypted into memory only after unlock; it is locked after five minutes without activity, when the page is hidden, or when you lock it manually. Closing or reloading the tab also loses the in-memory vault and key. The passphrase is not recoverable. **If you forget it and do not have an encrypted backup, your data cannot be recovered.**

The Windows launcher's automatic file copy survives closing the browser and clearing browser site data. It is still on the same device, so it does not protect against device loss, disk failure, or deleting `%LOCALAPPDATA%\Goodroot\vault.json`. Use **Encrypted backup** occasionally and keep a copy somewhere else you control, especially before moving to another device. The JSON backup contains encrypted data and the salt/parameters required for decryption, but not the passphrase. Restore a portable backup by choosing it on the unlock screen. If you use another host without the launcher, clearing its browser site data can remove its IndexedDB copy.

This browser app cannot protect data from malware, compromised devices or browsers, malicious browser extensions, or someone with access while it is unlocked. A browser may evict local site data. The AES-GCM key and decrypted records are handled by browser JavaScript, so do not treat this as a certified password manager or regulated financial system. For stronger privacy, use a trusted device and browser. The app uses system fonts and makes no requests to font or analytics services.

## Technical details

The app is plain HTML, CSS, and JavaScript with no build step or runtime dependencies. `app.js` contains the encrypted vault and finance features; `sw.js` caches only the same-origin app shell and bypasses the vault API. The Windows launcher accepts only same-origin encrypted-vault reads and writes on loopback and stores the encrypted envelope in the current Windows user's Local AppData folder. Bump `CACHE_NAME` in `sw.js` when publishing shell changes so offline clients receive the new version. On unlock, existing vaults receive the new starter categories; matching legacy Food and Transport subcategories are renamed in place so transactions keep their category IDs. Other existing categories and any categories still used by transactions or budgets are preserved.
