# AulaQR v1.0.0

PWA **Offline-First** para maestros (Android e iOS) diseñada para el pase de lista escolar mediante códigos QR.

## Características
- **Escáner QR (solo cámara trasera):** Usa `getUserMedia` con `facingMode: environment` y decodificación local con `jsQR` (sin conexión a internet).
- **Validación estricta de grupo:** Rechaza códigos QR que pertenezcan a otro grupo distinto al activo o fuera de su rango.
- **Identificación híbrida:** Lista numerada (`desde..hasta`) con soporte opcional de nombres por alumno.
- **Exportación a Excel (`.xlsx`):** Reporte del día seleccionado y reporte matricial por rango de fechas/mes mediante SheetJS.
- **Generación de QR y PDF:** Tarjetas `3×4` en tamaño Carta listas para imprimir mediante `qrcode-generator` y `jsPDF`.
- **Almacenamiento IndexedDB:** Base local `aulaqr_db` con migración automática desde `localStorage`.
- **Tema claro amigable y modo oscuro:** Conmutador en Configuración con persistencia local.

## Arquitectura

```mermaid
flowchart LR
    UI[index.html + styles.css] --> App[app.js]
    App --> IDB[(IndexedDB aulaqr_db)]
    App --> Vendor[vendor/ jsQR, qrcode, jsPDF, XLSX]
    SW[sw.js aulaqr-v1.0.10-prod] --> UI
    SW --> Vendor
```

## Formato de QR y Almacenamiento
- **Payload QR:** `PASE|<Grupo>|<Número>` (ej. `PASE|2B|12`).
- **Base de datos local (`IndexedDB`):** `aulaqr_db` (almacén `kv` con claves `groups` y `attendance`), con migración automática desde `localStorage` (`pase_lista_groups_v1`, `pase_lista_attendance_v1`).
- **Preferencias en `localStorage`:** `pase_lista_theme_v1` y `aulaqr_install_dismissed_v1`.

## Despliegue en GitHub Pages
Publicado como subcarpeta estática en `https://dbmo3.github.io/apps/AulaQR/`. Incluye `.nojekyll` en la raíz y rutas relativas (`./`) para funcionar sin build adicional.
