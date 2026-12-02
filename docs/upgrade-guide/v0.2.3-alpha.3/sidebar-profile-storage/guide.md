---
kind: upgrade-guide
description: "Desktop sidebar browser tabs now share persistent website storage across workspaces in the same profile."
---

# Desktop sidebar browser storage follows the profile

English | [中文](guide.zh.md)

## Change

Desktop sidebar browser tabs used to keep website storage in memory, separate by workspace. Tabs in the same Desktop profile now share website cookies and web storage across workspaces and application restarts. Other profiles and the Desktop application's own browser session still use separate storage. The Web sidebar is unchanged.

## Migration

1. Sign in again if a site was signed in only through the old in-memory partition. The upgrade does not copy its cookies or web storage.
2. Confirm in a sidebar tab from another workspace that the same site sees the same sign-in. After a restart, cookies that the site set to survive browser restarts and persistent web storage remain. If workspaces need different accounts for the same site, use separate Desktop profiles or a separate browser profile rather than using workspaces as a sign-in boundary.
