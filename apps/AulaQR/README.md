# AulaQR v1.0.0

**AulaQR** es una Progressive Web App (**PWA**) **100% Offline-First** para **Android e iOS**, diseñada para que docentes realicen el pase de lista escolar mediante códigos QR sin depender de conexión a internet ni servidores externos.

- **URL de producción:** `https://dbmo3.github.io/apps/AulaQR/`
- **Portal de apps:** `https://dbmo3.github.io/apps/`

---

## Arquitectura General

La aplicación funciona íntegramente en el navegador del dispositivo mediante 4 módulos visuales y una capa de persistencia local en **IndexedDB**:

```mermaid
flowchart LR
    subgraph UI["Interfaz Móvil (4 Pestañas)"]
        S["Escanear (Cámara Trasera)"]
        G["Generar QR (PDF 3x4)"]
        R["Reportes (Tabla y Excel)"]
        C["Configuración (Tema y Estado)"]
    end

    subgraph Core["Lógica (app.js)"]
        V["Validación estricta grupo/rango"]
        E["Exportación Excel (.xlsx)"]
        P["Generación PDF (Letter 3x4)"]
    end

    subgraph Storage["Persistencia Local"]
        IDB[("IndexedDB: aulaqr_db")]
        LS[("localStorage: tema y migración")]
    end

    SW["Service Worker (aulaqr-v1.0.10-prod)"] -.-> UI
    SW -.-> Vendor["vendor/ (jsQR, qrcode, jsPDF, SheetJS)"]

    S --> V --> IDB
    G --> P
    G --> IDB
    R --> E
    IDB --> R
    C --> IDB
    C --> LS
```

---

## Funcionalidades por Sección

1. **Escanear (`#view-scan`):**
   - Activa **únicamente la cámara trasera** (`facingMode: { exact: 'environment' }` con respaldo `ideal: 'environment'`) y atributos `playsinline muted autoplay` para compatibilidad con Safari iOS.
   - Decodificación continua en local con **jsQR** y enfriamiento de `1.8 s` entre lecturas idénticas.
   - **Validación estricta:** Rechaza códigos QR de otros grupos distintos al activo o números fuera del rango configurado.
   - Retroalimentación sonora (Web Audio API) y vibración (`navigator.vibrate`).
2. **Generar QR (`#view-generate`):**
   - Crea lotes por **nombre de grupo** y **rango numérico** (`desde`–`hasta`, máx. 300 por lote).
   - Permite capturar **nombres opcionales por alumno** (panel colapsable al crear o modal **Nombres** en *Grupos Guardados*).
   - Exporta tarjetas imprimibles en **PDF tamaño Carta** (`3×4` tarjetas por página).
3. **Reportes (`#view-reports`):**
   - Muestra KPIs en tiempo real (*Total*, *Asistieron*, *Faltaron*, *% Asistencia* y barra de progreso), filtros y marcado manual al tocar el estado.
   - Exporta **únicamente en Excel (`.xlsx`)** mediante **SheetJS**: reporte del **día seleccionado** y reporte matricial por **rango de fechas / mes** (hasta 62 días).
4. **Configuración (`#view-settings`):**
   - Switch de **modo oscuro** ergonómico (tema claro por defecto).
   - Muestra versión (`1.0.0`), grupos guardados, registros de asistencia y tamaño estimado en KB.
5. **Popup de instalación (Android / iOS):**
   - En Android captura `beforeinstallprompt` con botón directo de instalación.
   - En iOS Safari muestra guía de 3 pasos (*Compartir → Agregar a pantalla de inicio*).

---

## Formato de Datos y Almacenamiento

- **Payload QR:** `PASE|<Grupo>|<Número>` (ej. `PASE|2B|12`). También acepta `<Grupo>|<Número>`.
- **Base de datos `IndexedDB`:**
  - Nombre: `aulaqr_db` (versión `1`), *object store* `kv`.
  - Claves: `groups` (arreglo de grupos con `id`, `name`, `start`, `end`, `names`, `createdAt`) y `attendance` (`grupoId -> YYYY-MM-DD -> numeroLista -> { present, time }`).
  - Incluye migración automática única desde `localStorage` (`pase_lista_groups_v1`, `pase_lista_attendance_v1`).
- **Preferencias en `localStorage`:**
  - `pase_lista_theme_v1` (`light` | `dark`)
  - `aulaqr_install_dismissed_v1` (`1`)

---

## Seguridad y Offline

- **CSP estricta** definida en `index.html` (`default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:;`).
- **Cero dependencias de red en tiempo de ejecución:** Todas las librerías están empaquetadas localmente en `vendor/` (`jsQR.min.js`, `qrcode.min.js`, `jspdf.umd.min.js`, `xlsx.full.min.js`).
- **Service Worker (`sw.js`):** Estrategia *Network-First* con respaldo en caché para el shell (`index.html`, `styles.css`, `app.js`, `manifest.webmanifest`) y *Cache-First* para `vendor/` e `icons/`.

---

## Decisiones Técnicas y Compromisos (*Trade-offs*)

| Decisión | Justificación |
| :--- | :--- |
| **100% Offline en GitHub Pages** | Elimina costos de servidor y fallos por mala señal en aulas; en v1.0 los datos viven en el dispositivo sin sincronización en la nube. |
| **`jsQR` local vs `BarcodeDetector`** | `BarcodeDetector` no está soportado en Safari iOS; `jsQR` garantiza comportamiento idéntico en Android e iOS. |
| **`IndexedDB` + respaldo `localStorage`** | Mayor capacidad y escritura asíncrona sin bloquear la UI durante el escaneo continuo, manteniendo compatibilidad con navegadores restringidos. |

---

## Verificación Local y Despliegue

1. **Verificación de sintaxis y pruebas:**
   ```powershell
   node --check "apps/AulaQR/app.js"
   node --check "apps/AulaQR/sw.js"
   ```
2. **Despliegue en GitHub Pages:**
   - Subir el contenido a la rama `main` del repositorio `dbmo3.github.io`.
   - En GitHub: **Settings → Pages → Source: `main` / `/ (root)`**.
   - El archivo `.nojekyll` en la raíz asegura que todos los archivos estáticos se sirvan sin alteraciones.
