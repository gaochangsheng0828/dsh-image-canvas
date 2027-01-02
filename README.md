# GEasy简单画布

An endless board for AI image work inside DeepSeek Harness. Cards hold prompts or
images, lines between them carry reference images into a generation, and the
whole board is saved on your machine so it survives a restart.

## Where to find it

After the bundle is enabled, a square **GEasy简单画布** logo icon appears in the sidebar's
panel column (below the plugins and schedules icons). Selecting it opens the
board in the main column. The right sidebar's start page also gains a
**GEasy简单画布** guide card that opens the same board in that sidebar. The
icon button beside DSH's session-header utilities opens or focuses the same
right-sidebar panel directly.

## What it does

- **Add nodes.** Double-click empty canvas to open the add menu: **Text**,
  **Merge text**, **Image**, **Video**, **Whiteboard**, **Text file** or **Upload**. The
  menu has a search box, so a long list stays navigable; Escape closes it.
- **Two kinds of picture node.** An **Image** node is made for generation: it
  carries the prompt field, the snippet buttons, the model / ratio / resolution
  pickers and **Generate**. A **Material** node is what an upload, a dropped file
  or a paste creates: it shows the picture, its pixel size, crop and upscale —
  no prompt field, because there is nothing to
  generate from a file you already have. Dragging material onto an image node
  makes it a reference there.
- **Image nodes.** Each image node shows its picture — or a placeholder before
  one exists — with a **Try:** row (`Image to image`, `Image upscale`) that seeds
  the prompt. Below that sits the prompt field, with **@** to reference material,
  three snippet buttons (`Style`, `Palette`, `Composition`), model / ratio /
  resolution pickers, and **Generate** with a 1–4 count. With Nano Banana 3 a
  **Thinking strength** picker (Minimal / Medium / High) and a **Background**
  picker (Default / Transparent / Opaque) sit beside them; GPT Image models get
  **Quality** (low … max), and GPT Image 2.6 also **Complexity**.
  Hovering 1K / 2K / 4K shows the exact pixel size for the current ratio. The
  small square at the right of the prompt opens the same editor expanded, for
  long prompts.
- **Video nodes.** A video node generates from a prompt with the 65535 video
  models (Seedance, Grok Imagine Video and others from the task-group
  catalogue). Its model, resolution, ratio and duration pickers follow what
  each model supports. Link one picture into it for first-frame mode, or
  several for reference mode. The Host submits the task, polls it every two
  seconds for up to fifteen minutes, stores the returned MP4/WebM and the card
  plays it with standard video controls.
- **Text nodes.** A text node holds prose — a character sheet or a style note.
  Dragging from its dot onto an image node appends that text to the prompt, so a
  note can feed a whole branch of the board.
- **Whiteboard nodes.** Add a **Whiteboard** from the add menu and draw on it
  with a pointer. There are two round brushes — **Solid** and **Soft edge** — an
  **Eraser**, and shape tools (**Square**, **Triangle**, **Circle**, **Arrow**,
  **Dashed line**), plus **Select** and **Text**. These controls are icon
  buttons (hover shows their name). The board is unbounded: pan past the old
  420×300 area and keep drawing in world coordinates. **Text** places labels
  (Enter confirms, double-click edits). With **Select**, click a mark to move
  it, sweep empty space to box-select, then drag the corner handle to scale or
  the top handle to rotate the selection.
  A vertical brush-size slider (1–48) and a colour dot float over the canvas;
  the dot opens the palette. Each stroke keeps the brush, size and colour it
  was drawn with.
  **Undo** steps back the last stroke (repeat to walk further back), and
  **Export PNG** saves the current whiteboard view as a PNG named after the card.
  **Maximize canvas** opens the same whiteboard in a large dialog. The card has
  an output pin and an input pin, so it can be linked out and in like the other
  cards; its strokes are stored in the board document. With the whiteboard
  selected (or inside the maximized view), middle- or right-drag pans the
  whiteboard, the wheel zooms around the pointer, and a trackpad pinch or
  two-finger scroll zooms or pans too. With the whiteboard selected,
  **Ctrl+Z** (⌘Z on Mac) also undoes the last stroke.
- **Image to image.** Every node with content has a dot on its right edge. Drag
  from a dot and drop anywhere on the target card (not only its input port) to
  link it. On an image node that image becomes one of its references. A
  node accepts several; each shows as a thumbnail above the prompt, and the small
  **×** removes it.
  Pins sit at the vertical centre of every card, and connecting lines start and
  end there.
- **Upload.** Use the add menu, drop image files onto the canvas, or paste with
  Ctrl+V. Files are stored by their SHA-256 content
  address, so the same picture is kept once.
- **Preview.** Click the zoom icon on the picture to open a floating preview
  with download, crop, annotate and copy actions. Drag its header to move it,
  drag any edge or corner to resize it, or
  maximize it; several previews may stay open at once. With two open, **dual
  compare** lays them side by side filling the canvas area, with close controls
  and a prominent **Exit split compare** button to return them to floating
  windows. A vertical slider zooms;
  scrolling and double-click-reset still work. Right-click inside a preview to
  download or copy the picture.
- **Double-click a node** to zoom the canvas to that node and centre it.
- **Crop.** The crop dialog draws a drag-and-resize rectangle over the image with
  optional ratio presets (1:1, 4:3, 16:9, 9:16 and others). Applying it replaces
  the node's image; the previous version stays in the node's history and the
  arrows step back through it.
- **Slice into a grid.** Right-click a picture (or use the preview's **Grid**
  button) and pick a shape — 2×2, 3×3, 4×4, 2×3 and so on, or type your own rows
  and columns. Each tile is cut on the picture's own pixels and becomes its own
  card, labelled with its position (`图片 2-1`), placed in the same reading order
  and linked back to the source. The source is never modified: slicing fans a
  picture out, it does not trim it.
- **Upscale.** The **HD** button lives in the card's footer, once per card (the
  context menu offers it too), so a material card never shows two of them. It
  asks first — the dialog names the cost and the output size — then runs the
  upscale and drops the result on the board as a **plain picture card**, the same
  kind an upload makes: a picture and no prompt box.
  The output keeps the source's aspect ratio with the longest edge pinned to
  1360 px, so a tall picture stays tall and a wide one stays wide. The prompt asks
  for a 4K upscale — same composition, same subject, same light — and the model is
  fixed to `gpt-image-2.5-flare`, so the price is the one the dialog quoted no
  matter what the source card was set to. The source is untouched.
  **While it runs, the picture you clicked blurs in place** and a spinner with
  "Upscaling 12s" sits in the middle of it — the seconds tick, so you can tell a
  slow request from a dead one. Nothing else appears: no second card, and **no
  line**. When the result lands, its card and the line to the source arrive
  **together**, both selected, and the source unblurs. If it fails the source
  unblurs, the reason shows in the notice bar, and nothing is left on disk —
  including the case where the request fails the instant it is sent.
- **Annotate.** The preview's **Annotate** button opens a drawing layer over the
  picture: pen, arrow, box, **text** and an eraser that removes a whole mark,
  plus six colours, a thickness slider, undo, clear and Ctrl+Z (⌘Z on Mac).
  With a stroke selected the slider (2–48) and mouse wheel change that mark's
  width. Clicking the picture with the text tool drops a label — type, press
  Enter. Everything you draw is a live operation until you press **Done**, so
  undo and clear always act on what you see.
  **Editing marks:** with a tool armed, clicking a mark of that same kind picks
  it up and dragging moves it; clicking the picked mark again lets go, and
  pressing the active tool again leaves edit mode. Double-click a label to
  change its words, clear its text to delete it, or press Delete while it is
  picked. A text label also has corner **scale** and top **rotate** handles; its
  exported PNG uses the same scaled and rotated geometry. A box is picked by
  its outline, not by its hollow middle.
  **Done** bakes the picture and its marks into a new PNG at the picture's own
  resolution and **adds it to the board as its own card**, linked back to the
  one it came from; the source keeps its pixels and its history.
- **Cards have a title you can rename.** The title bar is only as wide as its
  words; click it, type, then press Enter or Tab (Esc puts it back). The picture
  still spans the full width of the card. Renaming writes the card's `title`;
  clearing it falls back to the default name on the next redraw.
- **Refresh.** The refresh icon in the top bar flushes anything unsaved first,
  then pulls the board from the Host and swaps in the cards and lines —
  **the view stays put**: no jump, no lost selection, no closed dialog reopened.
  It also asks the Host for finished jobs once, which is the handiest fix when a
  long generation finished but the page never reacted. Ids that no longer exist
  drop out of the selection, and the notice bar says "Refreshed".
- **Export and import.** Every change is saved to the Host automatically about
  half a second after you stop editing. The arrow menu in the top bar offers
  **Export** (JSON with every picture embedded) and **Import** (restores those
  pictures and puts the board back on the canvas).
- **Select.** Drag on empty canvas to sweep a selection box; every card it
  touches is picked up, and dragging any of them moves the whole group. Ctrl or
  Shift click toggles one card in or out. Delete removes the picked set — a
  single card still asks first, a sweep does not. A click on empty space clears
  the selection, and Escape drops it too.
- **Move a card.** Drag from the title bar, padding, a displayed picture or any
  non-editable area. Buttons, selects, inputs and textareas handle their own
  pointer and arrow keys, so selecting text or moving the caret never drags
  the node.
- **Arrange and group.** Select at least two cards and press Ctrl+G (⌘G on Mac)
  to space them evenly inside a frame. Click the group name to edit it, then
  press Enter to save or Escape to cancel. Drag the header to move all members.
  Click the header and press the shortcut again to tidy up the same group.
  **Ungroup** removes the frame and keeps the cards and their links.
- **Copy and paste.** Select one or more cards and use Ctrl+C then Ctrl+V
  (⌘C and ⌘V on Mac) within the same page. Each paste selects a fresh copy
  with the same layout and links between the copied cards. Running jobs stay
  with their original cards. Text fields keep their usual clipboard behavior.
- **Connect to something new.** Pull a line out of a card's dot and let go on
  another image card to link them. Let go on empty space instead and the add
  menu opens right there; whatever you pick — text, image or upload — is created
  at that spot and connected to the card you pulled from, in one gesture.
- **Navigate.** Right-drag to pan, or use Shift-drag or the middle button on
  empty space. Right-click a picture without dragging to open its menu. Scroll
  zooms anywhere on the canvas (centred on the pointer), **Show all**
  frames the whole board, and the minimap jumps to a place on the board. A
  focused node moves with the arrow keys (Shift for ten pixels at a time).
  On a Mac, a two-finger swipe (up/down/left/right) pans the canvas, the
  picture preview or an active whiteboard; pinch with two fingers, or hold
  ⌘/Ctrl while scrolling a mouse, zooms. On other systems a touchpad-style
  small-step or horizontal scroll also pans, while a classic mouse wheel still
  zooms.
  Panning keeps the selection: moving the view is not a deselect.

## 2026-12-31 feature update

- **Multiple canvases.** Use the tabs in the top bar to create, switch, close,
  drag-reorder and double-click-rename canvases. Each canvas has its own board.
- **Saving.** Choose an image output directory in Settings to mirror new images
  and videos there and autosave the default canvas as a JSON file. Each other
  canvas can be saved to its own JSON file; click **Saved / Unsaved** in the top
  bar to save immediately. The Host copy remains the in-app working store.
- **Generation defaults.** New image nodes remember the last used model and
  start at Auto ratio; Settings includes a default generation quality (1K/2K/4K,
  default 2K). Choosing Nano Banana 3 preloads 4K, high thinking strength and an
  opaque background. Image details can be collapsed to just the picture.
- **Video modes and prices.** Seedance video nodes support text-to-video,
  first-frame, first+last-frame and multi-reference modes (including a video
  reference). The Generate button shows an estimated price. The eye in Settings
  shows or hides model prices.
- **Groups.** Groups can be colour-coded and expose a pin that links all their
  images (up to 10) and one video to another node. With multiple nodes selected,
  right-clicking any selected node opens the menu with **Group** available.
- **VIP and Seedream 5.5.** The gold VIP button uses the same VIP password as
  the web edition. Once unlocked, the built-in `seedream-5.5` image model uses
  the local aggregation gateway (`http://127.0.0.1:8787`) without needing a
  separate API key in Settings. VIP unlock also persists on this Host.
- **Top bar.** The PSD square logo replaces the title; tabs, icons, tips, save
  status and version/update menu follow the web edition. An incoming connection
  shows the gold flowing highlight only while its target node is generating.
  The top-bar gear still opens Settings.
- **Zoom slider and multi-result pager (2027-01-02).** The picture preview zoom
  control is a thin vertical line with a solid round dot (drag it or use the
  arrow keys). Image nodes with several generated results show a compact
  `‹ 2/3 ›` pager in the title bar; previous/next switch results even while the
  prompt and parameters are collapsed, and no duplicate arrows remain below.
- **Mac trackpad gestures.** Two-finger swipes in any direction pan the main
  canvas, the picture preview window and the whiteboard (never zoom); zoom is
  reserved for pinch or ⌘/Ctrl + mouse wheel. Non-Mac touchpad-style small or
  horizontal scrolls pan too; a classic mouse wheel still zooms. The bottom
  hints follow the same wording on Macs.
- **Balance chip (2027-01-02).** The top bar shows the configured relay
  name and its remaining balance (for example `65535 · $11.00`) just before
  the save-status chip. The Host answers `GET /image-canvas/balance` by
  calling the relay's `GET /v1/usage` with the stored API key; it tries the
  configured host first and then the known 65535/65536 hosts, so task-group
  keys are covered too. The key never leaves the Host. Click the chip to
  refresh; it also refreshes every 60 seconds and after each generation
  finishes. A failed query shows `余额 —` with the reason in the tooltip;
  without an API key only the relay name is shown.

## The provider

Generation goes through an OpenAI-compatible endpoint:
`POST /v1/images/generations` for text-to-image and `POST /v1/images/edits` when
references are attached. Open **Settings** in the board's toolbar to set the base
URL, the model and the API key. The key is stored on this machine — in the DSH
credential store when available, otherwise in a file only your user account can
read — and is never written into the board document or sent back to the browser.

Use the **gear** icon in the toolbar to open Settings; it contains the API key
field. Only the mask is ever sent to the page, so the stored secret never
travels back.

The default base URL is `https://sub-proxy-us.65535.space` with the model
`gpt-image-2.5-flare`; point it at your own service if you use a different one.
A new card starts on that model, so the picker shows it rather than whichever
entry the catalogue happens to list first. A `*.65535.space` address reads the
console catalogue (with prices); any other OpenAI-compatible address is asked
for its own `/v1/models` list. The list loads even without an API key, and
Settings shows where the key came from and where the model list came from. A
custom model name typed in Settings is kept even when it is not in the list.

## Generation runs on the Host

Pressing **Generate** only *starts* the work: the Host owns the request and
records it as a job. Closing the panel, switching to another panel or reloading
DSH therefore no longer throws a picture away. The board resumes watching when
it comes back — a card saved as busy is picked up again, and the finished
picture is applied to it. Results are acknowledged once applied, so they are
never applied twice.

While a generation is running the board polls every two seconds. A card that is
marked busy with no job behind it — what a lost page used to leave behind — is
cleared instead of spinning forever.

Leaving the panel also flushes any pending save first: the debounce used to drop
the write that recorded "this card is busy", so the returning board thought the
card was idle and never looked for the finished picture. A board now asks the
Host as soon as it loads, whether or not any card says busy.

## Limits

- A generation waits up to 300 seconds for the provider and cannot be cancelled
  once it is sent.
- One upload may be at most 24 MB and must be PNG, JPEG, WebP or GIF.
- Image references are sent as `image` (one) or `image[]` (several) form fields,
  which is the conventional shape of the OpenAI edits endpoint. A provider with a
  different contract needs its own adapter.
  A picture pasted into a text field (the chat composer included) belongs to that
  field. Only a paste aimed at the board becomes a card, and with the right
  sidebar and the main panel both open only the one last clicked takes it.
- The ratio picker offers **Auto** first — the provider then chooses the frame
  from the prompt — followed by twelve fixed ratios: `1:1`, `4:3`, `3:4`, `4:5`,
  `5:4`, `16:9`, `9:16`, `3:2`, `2:3`, `2:1`, `1:2` and `21:9`. Ratio and
  resolution are separate: **Auto only changes the ratio**, and 1K / 2K / 4K
  stays selectable. Models that publish a resolution tier (Gemini and GPT Image
  families) are sent `size` as the ratio plus `resolution` as the tier; models
  without one get a literal `WxH` computed from the old 1360-long-edge table (so
  `16:9` at 1K is 1360×768 and at 2K 2720×1536). 4K is only offered where the
  upstream accepted it. Boards saved before this change stored a literal `WxH`;
  those are read back as ratio + tier. The same ratios, `2:1` and `1:2`
  included, appear in the crop dialog's presets; Auto is not a crop shape.
- A board saved by an earlier version used a separate generation node; on load
  those become image nodes with their prompt, size and history intact. A node that
  only ever held an uploaded picture becomes a material node.
- Assets no longer used by any node are deleted from disk a day after they stop
  being referenced. A board that arrives with no cards never triggers that sweep,
  so an empty or half-loaded page cannot wipe the asset store.
- Video generation is tied to 65535's task API; the video model list comes from
  that provider's catalogue and a video task may run for up to fifteen minutes.

## Data

The board document, settings and image assets live in
`$DSH_HOME/data/image-canvas/`. Turning the plugin off removes its sidebar entry
and panel but leaves that directory untouched; delete it to reclaim the space.

## Install

DeepSeek Harness has no separate "plugin store" beyond npm and Git: a plugin is
an ordinary package whose `package.json` declares `dsh.bundle.patch`.

**From this folder (a friend, or a zip you sent):**

1. In DSH open **Plugins** → **Add plugin**.
2. Choose the **local directory** option and point it at this folder
   (`Geasy-canvas`; the package inside is still named `dsh-image-canvas`).
3. Enable the bundle, then reopen DSH once so the new routes load.

**From a tarball (recommended when npm is unavailable):** download
the latest `dsh-image-canvas-x.y.z.tgz` from the
[releases page](https://github.com/gaochangsheng0828/dsh-image-canvas/releases),
then install it the same way (some DSH builds accept a `.tgz` path in
**Add plugin**). Verified: installing that tarball yields a working
package with its `dsh.bundle.patch` intact.

Distribution is by GitHub Release attachment only; the npm route is not used.

## Updates

Whether a user receives an update depends only on *how* they installed it:

| Installed as | What they get on a new release |
|---|---|
| `link:` local directory | **Nothing.** They keep their copy until they re-pull your folder. |
| Pinned version `"1.0.0"` | Nothing until they change the version. |
| Caret range `"^1.0.0"` (npm only) | New **1.x** releases on their next plugin update; 2.x needs consent. |
| `latest` | Every release, including breaking ones. |

Tags and Releases are published from this repository; installed plugins notice a
newer Release through the board's own update check (the green bar at the top).
The toolbar version chip gets a red dot while a newer Release exists. After a
user installs the new version, a Text node appears on the board describing what
changed in that release, signed 作者：gcs.

**What your current install is:** this folder is linked from the profile with
`link:E:/...`, which is why your own edits appear immediately and no one else
sees them. Publishing does not change that link — to receive npm updates
yourself, reinstall from the registry.

Every release that changes the client half needs DSH restarted before the new
code is live; the plugin manager reports `restart-required` when that is the
case.
