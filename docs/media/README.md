# Images

What the README and the docs show, and how to make them again.

| File | Source |
| --- | --- |
| `hero.jpg`, `dashboard-live.jpg`, `dashboard-toggle.gif` | A real session: RetroArch fullscreen on A Link to the Past, the deployed panel, the daemon run by hand with `RA_HISTORY=false` so the test leaves no sitting behind. Screenshots with `spectacle -b -n -f`, cropped to the game's screen. |
| every other `.png`, `panel-tour.gif`, `dashboard-tabs.gif` | The panel's capture mode on the synthetic scenarios (`pnpm visual`, which writes `.visual/out/<scenario>/`), cropped. No RetroArch, network or account involved. |

To refresh the synthetic ones after a panel change: `pnpm visual`, then crop
the captures at 1440p (`left-320x1440.png`, `right-320x1440.png`,
`dashboard-*.png`) with ImageMagick. GIFs are assembled with ffmpeg's
`palettegen`/`paletteuse` (no dithering): ImageMagick's frame optimisation
left stray pixels on the chips.

The real screenshots show a real RetroAchievements account (name, points, site
rank), which is public on retroachievements.org anyway. Crop any second screen
out before committing: it shows whatever else is open.
