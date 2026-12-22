# Sim v3 und lebendige Open World: Vertrag für alle Teile

**Stand:** 2026-12-22 · Branch `feat/sim-v3-open-world`. Dieses Dokument legt fest, was die parallel gebauten Teile voneinander wissen müssen. Wer einen Teil baut, ergänzt am Ende seinen eigenen Abschnitt (Umsetzung, Messwerte, Abweichungen).

## 1. Ziele

1. **Fahren fühlt sich echt an und macht Spaß.** Vier Räder mit eigener Federung, Reifen mit Längs- und Querschlupf, Motor mit Gängen, Gewicht, das man spürt. Ein Käfer fährt sich anders als ein T1. Beherrschbar bleibt es trotzdem: mit Tastatur und Daumen ohne Übung fahrbar, Drifts gewollt und haltbar.
2. **Die Open World lebt und gibt Gründe, irgendwo hinzufahren:** Verkehr, Aktivitäten, Abkürzungen, Sprünge, versteckte Orte.
3. **Die Optik ist ruhig-naturgetreu** (Nutzerentscheidung): kein oranger Schleier, keine Comic-Farben, keine Augen an den Autos.

Unverändert gelten: `CLAUDE.md` (Testregeln), der Server bleibt autoritativ, `src/shared` bleibt rein (kein three, kein DOM), Handy ist gleichwertige Plattform mit eigenem Budget, Party- und Rennmodus bleiben spielbar, Topspeed je Klasse 45–55 m/s, mit Boost rund 70 m/s.

## 2. Zustand des Autos (Protokoll v8)

### 2.1 Koordinaten

- Welt: +y oben, 1 Einheit = 1 m. Bei `yaw = 0` zeigt vorn nach +z und **links nach +x**.
- `x, z`: Punkt unter dem Schwerpunkt. `y`: Höhe des karosseriefesten Punkts, der auf ebenem Boden in Ruhelage auf Bodenhöhe liegt. In Ruhe gilt also `y = groundHeight(x, z)`; eingefedert liegt `y` darunter, im Flug darüber.
- `vx, vy, vz`: Geschwindigkeit des **Schwerpunkts** (`cgHeight` über dem Karosseriepunkt).
- `yaw, pitch, roll`: Euler-Winkel in der Reihenfolge Y-X-Z, genau `group.rotation.set(pitch, yaw, roll, 'YXZ')` in three.js. `pitch > 0` = Nase nach unten, `roll > 0` = linke Seite oben.
- `yawRate, pitchRate, rollRate`: Winkelgeschwindigkeit in Karosseriekoordinaten (um oben, links, vorn).

### 2.2 Räder und Antrieb

- `wFL, wFR, wRL, wRR`: Raddrehzahl in rad/s, positiv = vorwärts rollend.
- `rpm`, `gear` (0 = Rückwärtsgang, ab 1 vorwärts), `shiftTicks` (Zugkraftunterbrechung).
- `skid`: int 0..255, wie stark die Reifen rutschen. Steuert Qualm, Spuren und Quietschen, auch bei fremden Autos.
- `susp`, `loadX`, `rearGrip`, `betaPrev` sind Zustände der alten Sim. **Nicht in neuem Code benutzen**; der Physik-Teil entfernt oder ersetzt sie.

### 2.3 Räder für Optik und Effekte

`SimCar.wheels` (FL, FR, RL, RR) hält nach jedem Tick `contact`, Kontaktpunkt, `travel` (Radnabe gegen Ruhelage, + = eingefedert), `load`, `slip` und `surface`. Für fremde Autos, die der Client nicht simuliert, liefert `probeWheels(pose, params, scale, world, out)` aus `src/shared/sim/wheels.ts` dieselbe Geometrie.

Die Karosserie wird **direkt aus der Sim-Lage** gezeichnet. Es gibt keine zweite, nur optische Feder mehr.

### 2.4 Ereignisse

Zusätzlich zu den bisherigen: `gearShift` (neuer Gang in diesem Tick, sonst -1) und `scrape` (Karosserie schleift über den Boden, m/s).

## 3. Verkehr

Autos des Verkehrs sind echte Sim-Autos auf dem Server und lassen sich rempeln. Im Snapshot tragen sie das Flag `CAR_TRAFFIC = 1 << 5`. Sie stehen nicht in der Spielerliste, bekommen kein Namensschild und zählen in keiner Wertung.

## 4. Aktivitäten

Orte und Regeln liegen je Karte in `src/shared/maps/<map>/activities.json`, das Schema und die Auswertung in `src/shared/activities/`. Die Auswertung ist rein und läuft auf dem Zustand des Autos pro Tick, im Client wie auf dem Server gleich.

## 5. Umsetzung je Teil

(ergänzen die jeweiligen Teile)
