# dbmo3.github.io

Repositorio de aplicaciones web y PWAs *Offline-First* publicadas bajo `https://dbmo3.github.io/apps/`.

## Estructura

```text
dbmo3.github.io/
├── .nojekyll
├── README.md
└── apps/
    ├── index.html          # Portal de aplicaciones (https://dbmo3.github.io/apps/)
    └── AulaQR/             # PWA Offline para pase de lista escolar
        ├── index.html
        ├── styles.css
        ├── app.js
        ├── manifest.webmanifest
        ├── sw.js
        ├── README.md
        ├── icons/
        └── vendor/
```

## Aplicaciones Disponibles

- **[AulaQR](apps/AulaQR/README.md)** (`https://dbmo3.github.io/apps/AulaQR/`): Pase de lista escolar offline con cámara trasera, generación de QR en PDF (`3×4`) y exportación a Excel (`.xlsx`).
