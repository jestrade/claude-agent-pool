# Office art

The art in this folder (floors, walls, furniture and the pieces the characters
are composed from) comes from
[pixel-agents](https://github.com/pixel-agents-hq/pixel-agents), under the MIT
license (see `LICENSE-pixel-agents.txt`). Its character art is based on
[Metro City](https://jik-a-4.itch.io/metrocity-free-topdown-character-pack) by JIK-A-4.

The characters in `characters/` are generated with pixel-agents' own renderer:

```bash
git clone --depth 1 https://github.com/pixel-agents-hq/pixel-agents.git /path/to/pixel-agents
node scripts/build-pixel-assets.mjs /path/to/pixel-agents 24
```

The second argument is how many characters to generate. The same number always
produces the same characters.
