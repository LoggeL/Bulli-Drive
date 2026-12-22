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

### 5.1 Verkehr

**Aufbau.** Alles Reine liegt in `src/shared/traffic/`, die Verwaltung je Raum in `src/server/traffic/TrafficManager.ts`.

| Datei | Aufgabe |
| --- | --- |
| `laneGraph.ts` | Spurgraph aus dem Straßennetz: Rechtsverkehr, Spuren aus dem Profil, Abbiegekurven, Wenden auf befestigten Plätzen, Vorfahrt je Knoten |
| `driver.ts` | Fahrer: Spur, Abstand, Kreuzung, Umfahren, Hupen, Rückkehr auf die Spur. Schreibt nur Pedale und Lenkung wie ein Spieler |
| `junctions.ts`, `signals.ts` | Belegung der Kreuzungswege, Ampelphasen (gleiche Zahlen wie der Shader der Ampeln) |
| `rules.ts`, `placing.ts`, `sight.ts` | Tempo und Grenzwerte, Aufsetzen auf der Spur, wer was sieht |
| `nearMiss.ts` | Knappes Vorbeifahren: `nearMiss(gap, relativeSpeed)` liefert 0..1, `NearMissWatch` meldet jede Begegnung einmal und nach einer Berührung gar nicht |

**Spuren.** Der Graph entsteht beim Laden aus den Straßendaten (5–90 ms je Karte) und passt sich geänderten Straßen an. Gesperrt ist eine Spur mit Rampe, Hindernis, Wasser oder mehr als 30 % Steigung. Eine Spur, von der aus man nur in eine Sackgasse käme, trägt `through = false` und bekommt keinen Verkehr. Befahren werden 32,5 von 40 km (Bulli Bay), 20,7 von 23,7 km (Alpenpass), 23,9 von 32,6 km (Logge-Forge) und 3,7 von 8,8 km (Stunt-Forge, dort steht auf jeder zweiten Straße eine Rampe).

**Fahrer.** Geplant sind höchstens 0,35 g quer, auf losem Boden weniger, dazu 1,8 m/s² Gas und 2,4 m/s² Bremse. Die Lenkgrenze kommt aus den `VehicleParams`. An der Kreuzung rechnet er aus, wie lange er bis hinter jeden Punkt seines Wegs braucht, und wartet, wenn ein Spieler vorher dort ist. Steht ein Spieler im Weg, hupt er nach 3 s und fährt nach 5,5 s vorbei, wenn die Gegenspur frei ist. Wer festhängt, kippt oder im Wasser landet, wird außer Sicht neu gesetzt.

**Verwaltung.** 13 Autos je Free-Roam-Raum (`TRAFFIC_CARS`; Umgebungsvariable `TRAFFIC_CARS`, `0` = aus, in E2E-Läufen aus). Höchstens 32 Autos im Raum, Spieler gehen vor. Autos erscheinen und verschwinden nur außer Sicht: weiter weg als 330 m, oder mehr als 110 m und nicht im Blickfeld (75° je Seite). Kurz nach dem Erscheinen eines Spielers gilt stattdessen ein Mindestabstand von 45 m. Weit verstreute Spieler teilen sich die Autos. Ohne Spieler gibt es keinen Verkehr, in Party und Rennen nie.

**Netz und Client.** Verkehrsautos sind Mitglieder mit `BotSession` wie die Rennbots, mit `traffic: true` in `MemberInfo` und `CAR_TRAFFIC` im Snapshot. Der Client zeichnet sie wie fremde Autos, ohne Namensschild, auf dem Radar als kleinen blassen Punkt. Auf der Handy-Stufe sind nur die 5 nächsten bis 170 m sichtbar. Boost-Pads wirken auf Verkehrsautos nicht, auch nicht in der Vorhersage (`ignoreBoostPads`).

**Messwerte** (Bulli Bay, 5 simulierte Minuten, 2026-12-22, Entwicklungsrechner unter Last):

| Raum | Tick Mittel | Tick p99 | je Client |
| --- | --- | --- | --- |
| 1 Spieler, ohne Verkehr | 0,007 ms | 0,04 ms | 4,8 kB/s |
| 1 Spieler, 13 Autos | 0,044 ms | 0,13 ms | 15,6 kB/s |
| 4 Spieler, 13 Autos | 0,05–0,09 ms | 0,14–0,30 ms | 18,0 kB/s |
| 8 Spieler, 13 Autos | 0,083 ms | 0,29 ms | 21,2 kB/s |

20 simulierte Minuten mit 13 Autos auf jeder der vier Karten: keine Berührung, kein Auto aufgegeben, im Mittel 35–47 km/h, längster Halt 20 s (rote Ampel). Quer gemessen wurden Spitzen bis 0,58 g, weil Lenkkorrekturen zum Plan dazukommen.

**Grenzen.**

- Beschleunigt ein Spieler erst, wenn ein Auto schon abbiegt, kann es zur Berührung kommen.
- Ein Auto auf der Vorfahrtsstraße rechnet beim Geradeausfahren nicht mit Spielern, die ihm die Vorfahrt nehmen. Es bremst erst, wenn sie in seinem Weg sind.
- Bei Rot biegt niemand rechts ab. Straßen mit Rampen haben keinen Verkehr.
- Ein Wrack in Sicht bleibt liegen, bis niemand hinsieht, oder nach 20 s, wenn kein Spieler näher als 70 m ist.
- Damit die Ampeln zum Server passen, verschiebt der Client beim Betreten des Raums die Shaderzeit. Wellen und Wind springen dabei einmal.

**Für die neue Physik.** Der Fahrer liest `steerLock`, `steerFalloff`, `wheelbase`, `brakeDecel`, `wheelRadius`, `colliderOffset` und `colliderRadius`. Bleiben sie mit gleicher Bedeutung erhalten, sollte er ohne Änderung laufen. Geprüft ist er nur mit der bisherigen Physik; nach dem Zusammenführen `npx vitest run tests/shared/traffic tests/server/traffic` ausführen.

### 5.2 Aktivitäten

**Aufbau.**

| Ort | Aufgabe |
| --- | --- |
| `src/shared/activities/` | Schema, Punkte und Sterne (`rules.ts`), Auswertung je Auto und Tick (`tracker.ts`), Kombo (`combo.ts`), Fahrer-Level und Freischaltungen (`progress.ts`) |
| `src/shared/maps/<map>/activities.json` | Orte und Schwellen je Karte. Nicht im `worldHash`, denn sie haben keine Kollision |
| `src/server/activities/RoomRecords.ts` | Beste Ergebnisse des Raums |
| `src/client/activities/` | Schilder, Radar, Einblendungen, Codex-Seite, Speicher |
| `tools/activities/`, `scripts/activities-calibrate.ts` | Prüfung der Orte, Probefahrten, Schwellen |

**Bestückung.** Je Aktivität drei Sterne. Ein Test prüft, dass jeder Ort auf befahrbarem, trockenem Boden liegt, erreichbar ist und dass keine Straße mehr als 300 m ohne Aktivität hat.

| Karte | Blitzer | Tempozonen | Driftzonen | Sprünge | Zeitfahrten | Werbetafeln | Radkappen |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Bulli Bay | 12 | 6 | 9 | 8 | 6 | 18 | 28 |
| Alpenpass | 8 | 4 | 7 | 2 | 5 | 11 | 13 |
| Stunt-Forge | 5 | 2 | 4 | 5 | 2 | 8 | 12 |
| Logge-Forge | 10 | 6 | 6 | 12 | 5 | 16 | 22 |

**Regeln.** Alles startet beim Durchfahren, ohne Taste. Blitzer und Zonen gelten in beiden Richtungen, außer mit `oneWay` (Rampe oder Boost-Pad im Weg). In der Driftzone geht die laufende Kette bei Wandkontakt verloren, das schon Gutgeschriebene bleibt. Ein Sprung zählt nur mit sauberer Landung. Die Kombo verbindet Drift, Sprung, knappes Vorbeifahren, Windschatten und Topspeed und zahlt 2,5 s nach der letzten Aktion aus, ein Unfall löscht sie.

**Freischaltungen.** Sechs weitere Lackfarben (Level 2, 4, 6, 8, 10, 13) und das Surfbrett auf dem Dach (Level 3, im Codex abnehmbar). Die acht bisherigen Farben bleiben frei. Das Surfbrett sieht nur der Fahrer selbst, es wird nicht übertragen.

**Raum-Rekorde.** Der Server wertet seine eigenen Autozustände aus, ein Client kann kein Ergebnis einsenden. Neue Rekorde gehen als ein Ereignis `activityRecord` an alle, wer dazukommt, erhält die Liste im `roomState` (`activityRecords`, nur wenn es welche gibt). Beides ist im Protokoll v8 additiv. Bots und Autos mit `CAR_TRAFFIC` zählen nie. Kosten: 1,5 µs je Tick bei 8 Autos.

**Darstellung.** Schilder, Tafeln, Radkappen und Bodenlinien brauchen zusammen höchstens 4 Draw Calls und 4 700 Dreiecke auf dem Handy, 5 Draw Calls auf dem Desktop. Ferne Schilder wachsen im Shader, damit sie lesbar bleiben. Verdeckt ein Stamm oder eine Laterne das Schild, rückt es bis zu 12 m an der Straße entlang (`markerLayout.ts`).

**Speicher.** `localStorage`, Schlüssel `bulli-activities-v1`. Ist der Speicher gesperrt oder voll, gilt der Fortschritt für den Besuch. Sterne sinken nicht, wenn Schwellen neu gesetzt werden.

**Nach Änderungen an Physik oder Straßen.**

1. `npx tsx scripts/activities-calibrate.ts` fährt jede Aktivität mit jedem Auto und zeigt Vorschläge, `--write` trägt sie ein (alle Karten rund 1 Minute).
2. `npx vitest run tests/tools/activities.test.ts tests/client/activities` prüft die Orte auf der neuen Karte.

Die Schwellen im Repo stammen aus der bisherigen Physik (Schwerkraft 15).

**Grenzen.**

- Die Probefahrten nutzen einen einfachen Fahrer. Auf dem Eis des Alpenpasses schafft er die Driftzonen nur mit Geländewagen und Pickup, dort beruhen die Schwellen auf diesen beiden.
- Rekorde gelten, solange der Raum besteht.
- Blitzer, Tempozone und Zeitfahrt rechnen auf Client und Server getrennt. Nach einer Korrektur der Vorhersage können Anzeige und Rekord um eine Stelle abweichen.
