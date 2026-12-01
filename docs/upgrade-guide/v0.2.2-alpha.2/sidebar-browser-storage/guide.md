---
kind: upgrade-guide
description: "Desktop Sidebar Browser no longer isolates site data by workspace or discards it when the application quits."
---

# Desktop Sidebar Browser shares site data across workspaces

English | [中文](guide.zh.md)

## Change

All workspaces and Sessions in one Desktop profile now share the same website sign-ins. Persistent cookies and site storage can survive a restart; closing a tab or signing out of DSH does not clear them. The old in-memory data is not migrated, and no data is imported from Chrome.

## Migration

1. If you used different workspaces to keep website accounts separate, use separate Desktop profiles or separate profiles in an external browser instead.
2. To use the shared account, sign in once in the Sidebar Browser and open the same site in another workspace of the same Desktop profile. Check the account shown there before continuing. After restarting DSH, sites that use session cookies, expire a login or require verification may still ask you to sign in again.
