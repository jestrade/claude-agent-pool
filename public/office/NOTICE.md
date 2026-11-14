# Arte de la oficina

El arte de esta carpeta (suelos, paredes, muebles y las piezas con que se
componen los personajes) viene de
[pixel-agents](https://github.com/pixel-agents-hq/pixel-agents), con licencia MIT
(ver `LICENSE-pixel-agents.txt`). Su arte de personajes se basa en
[Metro City](https://jik-a-4.itch.io/metrocity-free-topdown-character-pack), de JIK-A-4.

Los personajes de `characters/` se generan con el propio renderizador de
pixel-agents:

```bash
git clone --depth 1 https://github.com/pixel-agents-hq/pixel-agents.git /ruta/pixel-agents
node scripts/build-pixel-assets.mjs /ruta/pixel-agents 24
```

El segundo argumento es cuántos personajes generar. Siempre salen los mismos
para el mismo número.
