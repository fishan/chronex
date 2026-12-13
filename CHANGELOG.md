# Change Log

All notable changes to the "Chronex" extension will be documented in this file.

## [0.0.4] - 2026-12-13

### Added
- **AI mode**: a toolbar button in the Chronicle panel. While on, Chronex watches the workspace on disk and commits what changed there in batches, marked `source: "ai"`, without the "modified outside of VS Code" dialog. Deletions of files and folders are recorded and can be restored. Human edits in the editor keep the usual batching (debounce, interval, manual save) and are not marked `ai`.
- Settings `chronex.aiMode.enabled`, `chronex.aiMode.exclude`, `chronex.aiMode.include`, `chronex.aiMode.debounce`.
- MCP tools `chronex_workshop_create_note` (always creates a new note) and `chronex_workshop_delete_note` (removes a note and moves its file to the trash).
- `chronex_status` reports `aiModeActive`.

### Fixed
- `chronex_begin_external_edit` now really suppresses the "modified outside of VS Code" dialog for the files it covers.
- The dialog no longer appears while an editor commit for the same file is still pending (timer lookup used the wrong key).

## [0.0.1] - 2025-12-10

### Added
- **Track Timeline Visualization**:
    - Introduced interactive "Swimlane" view for file history tracking.
    - Added **Activity Heatmaps**: Visual representation of work intensity on files.
    - **Time Travel**: Click on any point in the timeline to open the file version at that specific timestamp.
    - **Diff Integration**: Right-click on any activity block to compare the file state between the start and end of a session.
- **Enhanced Navigation**:
    - Added visual hierarchy lines to the Track Navigation tree for better readability.
    - Implemented a resizable sidebar for flexible workspace management.
    - Added a draggable "View Settings" panel to control opacity, blending, and compression.
- **UX Improvements**:
    - Added "Reset Layout" button to quickly restore the default view.
    - Implemented smart viewport constraints to prevent the timeline from scrolling out of view.
    - Improved Context Menus for both tracks and file activities.
- **Licensing & Legal**:
    - Added End-User License Agreement (EULA) enabling free personal use.
    - Included Third-Party Software Notices.

### Fixed
- Resolved an issue where the Webview canvas would disappear after initialization.
- Fixed viewport boundary logic to ensure the timeline stays within the visible area.
- Corrected hit-testing for small activity blocks (single commits are now clickable).
- Fixed hierarchy line rendering in the navigation tree (replaced dots with proper lines).