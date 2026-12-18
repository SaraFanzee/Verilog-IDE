# Verilog IDE changelog

[简体中文](CHANGELOG.md) · English

## v1.2.5

- Zoom large schematics more smoothly. A preview follows the pointer while you scroll, then the diagram redraws at full detail. Large zoom jumps and zooming out after a pan trigger an immediate redraw if the preview cannot cover the panel.
- Reduced overlapping layers in densely wired diagrams by applying overview transparency to wire and pin strokes. Wire hit areas, tooltips and click-to-pin highlighting are preserved.

## v1.2.4a

- Fixed missing parts of large schematics and display glitches elsewhere in the workbench at high zoom levels. Painting stays within the schematic panel, and wheel events in the same frame share one viewport update.
- Fixed flicker elsewhere in the diagram when moving the pointer over wires. Hovered and pinned wires now change color directly to reduce redraw work.

## v1.2.4

- Click a schematic wire to keep it highlighted as you pan, zoom or fit the diagram to the window. Click another wire to switch the highlight or click empty space to clear it.
- Panning and rapid wheel zooming now redraw the schematic less often for smoother navigation. Layout, routing searches and simulation run more efficiently, and the display skips updates for unchanged signal values.
- Wires now extend to symbol edges in a single stroke. When moving junctions, automatic layout uses horizontal and vertical branches to reduce diagonal segments.
- Live lint diagnostics and editor markers remain visible alongside synthesis results. The **Synthesis and lint settings** dialog keeps the same size across tabs.

## v1.2.3

- Live lint now defaults to full hierarchy elaboration and the Strict preset. It adds 56 checks to slang’s 113 defaults, covering widths, signedness, unsigned arithmetic shifts, implicit nets, port connections, undriven signals and inferred latches.
- Choose Quick lint under **Synthesis and lint settings → Lint** when dependencies are incomplete. This mode may miss issues that depend on instance hierarchy or parameter overrides.
- Choose slang defaults, Strict, All warnings or Custom. Search 250 rules by category, ID, flag or description and set each to Ignore, Warning or Error. Common extra slang arguments are supported. Lint preferences are saved locally.
- The Simplified Chinese interface now shows Chinese explanations in Problems and editor markers. Switching languages refreshes existing diagnostics immediately. Hover over a row for the English message. The log preserves the original tool output.
- GitHub Actions now builds, tests and publishes Windows and Linux x64 archives, bilingual release notes and SHA-256 checksums when a stable version tag is pushed.

## v1.2.2

- Submodule inputs now inherit arrival times from the parent on each bit. Opening an instance highlights its segment of the top-level critical path and preserves the total delay and path order. Instances outside that path show no local highlight.
- Renamed the Chinese label for Deposit from “写入一次” to “单次写入” in the memory editor. Write behavior is unchanged.
- Fixed synthesis on Windows when memory initialization files have non-ASCII paths.
- Signal columns now resize proportionally with the inspector. Hover over a signal to see its type. Waveform hints appear only on watch marks. Updated time step terminology and corrected the divider arrows’ click targets.

## v1.2.1

- The source editor now fills the left column, with the schematic above the waveforms on the right. Click the left divider arrow to hide the editor or the right arrow to maximize it. The edge arrow restores the previous split.
- Adjust the step size, clock period, end time and playback speed directly in the title bar. The file name and type stay in the editor. The timing controls slide out and back in with the schematic when switching to and from the full-width editor.
- The simulation progress bar follows the schematic width as you resize panels or collapse the inspector.
- Restored the logic legend below the schematic. Waveforms and wires now share the colors for 0, 1, X and Z and update together when you change the palette.

## v1.2.0

- Switch between Editor only, Side by side and Hide editor. The app starts in Editor only and switches to Side by side on synthesis. Waveforms span the workspace, and the split ratio is retained for the session.
- See the current file and module in the source editor. Problems and Log have separate tabs. Click a diagnostic to jump to its line and column. Synthesis settings are grouped under General, Paths and parameters, and Yosys commands. Changes take effect on Save.
- Browse signals by module instance. Only the top level is expanded initially, and search expands matching paths. The component list shows the total instance count.
- Read the exact time at the waveform cursor and locate it in the overview. Adjust playback from 1 to 100 ns/s on a logarithmic scale. The memory editor separates Simulation and Initial values.
- Schematic zoom now uses the fitted view as 100%. Short wires leave room for labels. Fixed arrival delays for buses with constant bits or buffers across module boundaries. Critical path highlights preserve pin signal colors.
- Speed up wide bus splitting and joining, high-fanout routing and local layout refinement. Reduce checkpoint copying and idle time in the simulation worker, and speed up waveform generation and recomputation after stimulus edits.

## v1.1.0

- Inspect RAM, ROM and register files at the simulation cursor in the new memory editor. Jump to addresses, search values, fill ranges, copy, paste, import and export data. Combine banks or display RISC-V register aliases.
- Pause to deposit a value into independently mapped storage. Later circuit writes can overwrite it. Deposits replay after rewinding and can be undone, redone or removed.
- Stage RAM and ROM initial values and apply them by resynthesizing. Applying images clears deposits. Edits last for the current session, so export data to keep changes.
- Resolve relative filename literals in `$readmemh` and `$readmemb` from the directory of the saved HDL source.
- See cursor values in the signal list using each signal’s selected radix. Hover over a wire to see its arrival delay from critical-path analysis. Buses show the latest arrival.
- Fix ABC gate mapping in the Linux portable package by restoring the link to the `yosys-abc` launcher.

## v1.0.3

- Support vertical wire connections at top and bottom schematic ports. Multiplexer and tri-state buffer control pins now connect from above.
- Show each `$bmux` and `$pmux` data candidate on its own schematic pin. The synthesized netlist and simulation still use Yosys's packed ports.
- Restore critical-path highlighting through module feedthroughs. If combinational feedback reaches an endpoint, show the closed loop and the affected endpoint.
- Center and shrink the `>` marker on splitter and joiner symbols and match its color to the port labels.

## v1.0.2

- Fix splitter and joiner wiring in schematics. Connect ports that need the full bus directly to the bus, and route only the required slices through the splitter. Prefer the original input name on shared branches so an output alias does not appear to be the source.
- Add a right-pointing `>` marker to splitter and joiner symbols. Critical-path highlighting follows each adapter from input to output.

## v1.0.1

- Size custom module symbols to fit the widest port label on each side, keeping full input and output names visible without overlap.
- Fix an extra wire in the parent schematic that connected a child module’s output back to its input bus when the child forwarded a selected bit. The bit selection remains visible inside the child module.

## v1.0.0

- Open the language menu from the title bar icon to switch between Simplified Chinese and English.
- Open HDL files through system file associations. Improve schematic symbol and label alignment.
- Simulate RTL buffer cells generated by Yosys.
- Keep synthesis running when HDL tool output exceeds the log limit, and truncate the displayed log.

## v0.1.19

- Switch between Simplified Chinese and English from the title bar. The workbench updates immediately and saves the selection. Monaco’s built-in menus and Command Palette use the selected language the next time the app launches.
- Toolbars wrap to the available panel width, and text buttons can display longer labels in narrow panels.
- Add English documentation and historical changelogs. A horizontal rule separates the Chinese and English release notes.
- Match the NOT gate’s inversion bubble, the XOR gate’s extra arc, and both XNOR details to their gate outline and critical-path colors.
- Center the divider between the source editor and the results area. Increase the collapse and expand buttons from 26 to 208 pixels tall while keeping them 12 pixels wide.
- Draw the title bar divider below the native window controls so it spans the full window at different interface zoom levels.

## v0.1.18

- Translate common editor context-menu and Command Palette commands into Chinese.
- Center workbench button icons and clock icons in the signal list vertically.
- Align the delay heading above the component delay controls.
- Document synthesis results, waveform editing, clock triggering, and component delays.

## v0.1.17

- Narrow the synthesis settings button. Use consistent time-step terminology and show single-step and cycle-step icons as `>|` and `>||`.
- Show clock, input, and output icons before names in the signal list. Their colors follow the schematic, and tooltips explain how to add or remove watches.
- Show the total component instance count and place the zero and default delay buttons below the delay heading on the right.
- Make Follow cursor and Critical path highlighted toggle buttons. Rename the waveform edit range to Default edit range.
- Maintain critical-path stroke widths for single-bit wires and buses when zooming out.

## v0.1.16

- Refine schematic junctions and local routing to eliminate avoidable detours and corners.
- Put the fit controls between zoom out and zoom in, and use a color wheel for schematic colors.
- Adopt the MIT license and include it in both Windows and Linux packages.

## v0.1.15

- Move New, Open, and Save to the editor header with synthesis and its settings on the right.
- Reduce the main title bar and window controls from 46 to 32 logical pixels.
- Center the top module or scope path in the schematic header. Parent scopes remain clickable, and narrow headers give the path its own row.

## v0.1.14

- Add RTL and gate-level tabs to the schematic. The first synthesis defaults to RTL. Changing tabs rebuilds the current sources and settings at the selected level and preserves the panel width. Selecting the active tab skips the rebuild.
- Move synthesis and its settings dropdown to the right side of the editor header.

## v0.1.13

- Use the reference v0.1.12 tri-state buffer size for both gate-level `$_TBUF_` and RTL `$tribuf`. Keep the pin names inside the triangle and show connected constants on hover. Instances of the same cell or submodule type share a size within a diagram.
- Give the multiplexer title and output Y dedicated space. Shorten long input constants such as `B=D…` and show the full assignment on hover.

## v0.1.12

- Narrow the `$tribuf` triangle by one third compared with v0.1.11. Keep its height and move Y closer to the tip while preserving clearance for the A, EN, and Y labels.

## v0.1.11

- Add persistent colors for the critical path and schematic canvas. The path, pins, component outlines, and delay readout share the critical-path color.
- Move A, EN, and Y inside the `$tribuf` triangle, with inputs and output in separate columns. Reserve space for pin labels with constants.

## v0.1.10

- Qualify unnamed bus joiner and splitter port labels with the component instance name, for example `$procmux$50.B[14:0]`. Apply the same naming to hover mappings. Use the driving instance and port when a splitter connects several components.

## v0.1.9

- Remove the general app menu. The file toolbar starts with New, while the editor retains edit shortcuts and context-menu actions for Undo, Redo, Cut, Copy, Paste, Delete, and Select All.
- Use `F11` for full screen and `Ctrl++`, `Ctrl+=`, `Ctrl+-`, or `Ctrl+0` for interface zoom.
- Iterate routing cleanup by straightening wires, removing corners, and compacting whitespace until no further improvements are available.
- Add borders to multibit buses and their pins. The center still shows the logic state, and the border color is saved separately.

## v0.1.8

- Fix gaps on the outside of right-angle corners in wires and buses, including at different zoom levels.
- Review RTL and gate-level routes after routing. Prefer direct runs and then a single right angle, keeping detours where obstacles, occupied segments, or junctions require them.
- Align directly connected pins in dense diagrams where possible. Compact empty rows and columns while preserving component sizes, port contacts, crossings, and connections.

## v0.1.7

- Draw bus joiners and splitters as thick vertical lines with inputs on the left and outputs on the right. Show declared ranges, repeated bits, and constants, and show their mapping on hover.
- Connect XOR and XNOR inputs to the outermost curve at each pin’s height. Verify the connection points on the Lab6 ALU.

## v0.1.6

- Share signal radix choices across the schematic, signal list, and waveform watch list. Signals on the same wire can keep separate choices.
- Add remove and radix buttons to waveform watch rows.
- Draw inversion bubbles with transparent interiors and separate shared wire labels with commas. Size input and output symbols to accommodate 32-bit binary values.
- Add bus joiners and splitters that preserve slices, fan-out, repeated bits, and constants. In Lab6, `src1` uses a single 32-bit bus and the bitwise XNOR shows A, B, and Y.

## v0.1.5

- Keep inversion bubbles round when logic gates are widened.
- Apply timing edits after a brief pause, on Enter, or on blur. Keep the last valid settings when a draft is invalid.
- Replace New, Open, and Save with icons, use two bars for Pause, and move the current/total time beside playback.

## v0.1.4

- Highlight the longest propagation path in the current schematic scope. Show its total delay and component order, and recompute after delay or time-step edits.
- Widen logic gates by 50% and narrow multiplexers by 25%.
- About halve the size of the editor divider arrows and blend their edges into the divider.

## v0.1.3

- Show the editor full-width at launch and at one quarter of the workspace after synthesis. The divider supports dragging and toggling between hidden, quarter-width, and full-width views.
- Move simulation controls above the schematic. Default to a 50 ps step, 1 ns clock period, 100 ns end time, and adjustable playback. Use icons for return to zero, step, and step one cycle.
- Place inputs on the left and outputs on the right. Layer and split dense gate-level circuits into columns. Add separate port and component colors and include bus width in hover details.
- Allow dragging the waveform time-window edges and panning the entire selection.
- Open synthesis settings from the dropdown next to Synthesize, with Yosys command hints, extra commands, and a log of the scripts used.

## v0.1.2

- Use ANSI gate symbols with different input and output colors. Orthogonal nets distinguish crossings from connected junctions and label source variables where they map to the netlist.
- Add pointer-centered zoom, drag-to-pan, and right-click waveform watches for schematic wires, including internal nets.
- Restore delays by default. Set relative delays by component type, zero them, or restore defaults.
- Divide waveform major ticks into ten parts. Default edits to the current clock cycle and support binary, hexadecimal, unsigned decimal, and signed decimal display.

## v0.1.1

- Add functional and delayed simulation modes. Default to zero-delay functional simulation for comparing steady-state logic values.
- Extend the four-state Yosys `$bmux` model to merge candidate bits for X or Z selector values.
- Disable state recoding in gate-level synthesis when probe preservation is enabled.

## v0.1.0

- Release Windows and Linux x64 desktop packages with bundled HDL tools. Support multiple Verilog/SystemVerilog files, live lint of unsaved sources, and configurable RTL and gate-level synthesis.
- Provide interactive four-state simulation through color-coded hierarchical schematics and waveforms. Locate component types and set delays from the component list.
- Detect clocks and support custom periods, stepping, playback, signal watches, and waveform zoom, pan, and cursor follow.
- Edit stimuli from both the schematic and the waveform, with temporary and persistent edit ranges.
- Preserve earlier simulation results after stimulus changes and recompute from the affected time, prioritizing the cursor and visible waveform range.
