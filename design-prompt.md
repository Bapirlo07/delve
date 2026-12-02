Design a trivia game for phone and desktop called "Delve": a daily general-knowledge
quiz where every correct answer takes the player deeper into a dungeon.

CORE IDEA
- Players type their answers (no multiple choice). Each prompt has many valid answers,
  e.g. "Name a planet" or "Name a chess piece".
- Rarer correct answers earn more points. Points become depth: 1 point = 1 step down.
  A round is 7 prompts, 25 seconds each, max 700 steps.
- The whole screen is a descent: the further you go, the darker, stranger and more
  dangerous the dungeon looks.

PLATFORM
- One responsive web app that works on phone and desktop, installable on both
  (home-screen icon on phone, app window on desktop).
- Phone (portrait, 390x844 base frame): one-handed play, dungeon scene in the top half,
  prompt, input and buttons in the bottom half.
- Desktop (1440x900 base frame, scales down to 1024 wide): the dungeon shaft is a tall
  column on the left (about 60% width) so the descent feels big; the right panel holds
  the prompt card, timer, input and answer reveals. Content never stretches edge to edge
  on wide screens; max width around 1440.
- Tablet / small laptop (768–1023 wide): phone layout, centered, with larger scene.
- Desktop input: keyboard first. Input is focused automatically, Enter submits,
  Esc opens the pause menu. Show small key hints (e.g. "Enter ↵") next to buttons.
  Hover states on every clickable element.
- Phone input: large tap targets (at least 44px), the input stays visible above the
  on-screen keyboard.

DEPTH LAYERS (each layer changes the scene, palette and ambient animation)
1. Cellar (0–100): wooden beams, barrels, warm torchlight, dust motes drifting.
2. Catacombs (100–250): stone walls, skull niches, cobwebs, flickering candles.
3. Crypt (250–400): sarcophagi, green spectral mist, faint ghost silhouettes.
4. Magma forge (400–550): cracked walls, glowing lava seams, rising embers.
5. The deep vault (550–700): crystal caverns, a sleeping dragon on a gold hoard
   at the very bottom.

RARITY TIERS (answer badges)
- Copper (common), Silver (uncommon), Gold (rare), Relic (legendary).
- Each tier gets its own badge shape, colour and reveal effect; Relic gets the biggest
  moment (screen-wide light burst, coin shower).

KEY ANIMATIONS
- Descent: on a correct answer the camera scrolls down through the dungeon shaft;
  a step counter rolls up; the player's torch bobs as they walk down a spiral stair.
- Torch light radius shrinks slightly with depth; the edges of the screen get darker.
- Answer reveal: badge drops in and bounces; "+X steps" floats up and fades.
- Wrong answer: input shakes, torch flickers, a little dust falls from the ceiling.
- Timer: a burning fuse or candle that melts down over 25 seconds.
- Layer change: short full-screen transition with the new layer's name carved in stone.
- Idle: subtle ambient loops per layer (dust, candles, mist, embers, crystal shimmer).

SCREENS TO DESIGN
1. Home: dungeon entrance door, "Today's delve" and "Raid mode" buttons, streak count,
   best depth.
2. Play: dungeon scene (top), prompt card, timer, text input + "Descend" button (bottom).
3. Answer reveal: rarity badge, points, the 3 rarest answers shown as treasure cards.
4. Layer transition: full-screen stone title card.
5. Results: final depth on a vertical dungeon map with markers for each answer,
   tier breakdown, share card (square image with emoji-free text summary).
6. Settings: sound, haptics, reduced motion, theme contrast.

RAID MODE (multiplayer, 2–8 players)
- Host creates a raid → gets a 4-letter room code + share link. Others join with the code.
- Lobby: players sit around a campfire in the dungeon entrance; each picks a name and a
  hero icon (knight, rogue, mage, dwarf, etc.). Host sees a "Start raid" button.
- Play: everyone gets the same prompt at the same time. The dungeon shaft shows every
  player as a torch marker with their icon, descending as they score: a live race.
- "Lone find" bonus: an answer no one else in the room gave earns extra steps,
  shown with a special badge and a short spotlight animation.
- After each prompt: a quick reveal of everyone's answers as cards flipping over.
- Results: a podium in the deep vault (1st/2nd/3rd), each player's best answer,
  and a "Raid again" button for the host.
- Extra screens: Join (code input), Lobby, Raid play (with player markers),
  Round reveal, Podium.
- Desktop Raid layout: the shaft with all player markers on the left, a live
  leaderboard (name, icon, depth, answered/thinking status) on the right under the
  prompt. Phone Raid layout: leaderboard collapses into a small strip of player icons
  above the input; tap to expand.
- Phones and desktops can join the same raid.
- States: waiting for players, player disconnected, host left, room full.

VISUAL STYLE
- 16-bit pixel art, chunky and readable on small screens. Crisp pixel edges, no blur;
  sprites designed on a 16x16 / 32x32 grid and scaled up by whole numbers.
- Palette: warm torch amber and parchment for UI, cool stone greys and deep purples for
  the dungeon, tier colours copper/silver/gold/teal-glow for Relic.
- Typography: a bold carved/serif display font for titles and prompts, a clean sans for
  input and numbers (tabular numerals for the step counter).
- UI cards look like parchment or stone tablets, with high text contrast.

ACCESSIBILITY
- Every text meets WCAG AA contrast, even in the darkest layers.
- Reduced-motion mode: replace scrolling/particles with simple fades.
- Never rely on colour alone for tiers: each has a distinct icon and label.

DELIVERABLES
- Every screen in both a phone frame (390x844) and a desktop frame (1440x900).
- All solo screens in the Play state for at least the Cellar and Crypt layers.
- All Raid mode screens and states listed above.
- Badge set for the 4 tiers, timer states, input states (empty, error, correct, wrong).
- A short motion spec (durations and easing) for the descent, reveal, layer transition
  and Raid round reveal.
- App icon and splash screen.

Keep it fully original: original name, characters, art and UI, not based on any
existing game's branding or look.
