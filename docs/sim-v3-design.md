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
- `susp`, `loadX`, `rearGrip`, `betaPrev` der alten Sim gibt es nicht mehr (5.4).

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
| `nearMiss.ts` | Knappes Vorbeifahren an Spielern und Verkehr: `nearMiss(gap, relativeSpeed)` liefert 0..1, `NearMissWatch` meldet jede Begegnung einmal und nach einer Berührung gar nicht. Punkte daraus macht die Combo (5.2) |

**Spuren.** Der Graph entsteht beim Laden aus den Straßendaten (5–90 ms je Karte) und passt sich geänderten Straßen an. Gesperrt ist eine Spur mit Rampe, Hindernis, Wasser oder mehr als 30 % Steigung. Kanten mit dem Tag `noTraffic` bekommen keine Spuren. Eine Spur, von der aus man nur in eine Sackgasse käme, trägt `through = false` und bekommt keinen Verkehr. Befahren werden 41,5 km Spur auf Bulli Bay, 20,7 km auf dem Alpenpass, 23,9 km in Logge-Forge und 3,7 km in Stunt-Forge (dort steht auf jeder zweiten Straße eine Rampe).

Jede Spur hält neben dem breitesten Auto Platz zu allen Collidern: 0,2 m auf der Straße, 0,7 m in Abbiegekurven, 0,6 m beim Wenden (`HULL_ROOM`). Gemessen wird entlang der ganzen Länge des Autos, nicht nur in seiner Mitte. Steht ein Mast näher, entfällt die Kurve.

**Fahrer.** Geplant sind höchstens 0,35 g quer, auf losem Boden weniger, dazu 1,8 m/s² Gas und 2,4 m/s² Bremse. Die Lenkgrenze kommt aus den `VehicleParams`. Gelenkt wird auf einen Punkt 0,6 s voraus (3–14 m), gemessen an der Fahrtrichtung und nicht an der Nase: In engen Kurven wandert die Mitte des Autos nach innen, und nach der Nase gelenkt schnitte es jede Ecke. Haltelinien beachtet der Fahrer auch auf den nächsten Spuren, denn hinter einer Kreuzung kann die nächste Ampel zehn Meter entfernt sein. An der Kreuzung rechnet er aus, wie lange er bis hinter jeden Punkt seines Wegs braucht, und wartet, wenn ein Spieler vorher dort ist. Steht ein Spieler im Weg, hupt er nach 3 s und fährt nach 5,5 s vorbei, wenn die Gegenspur frei ist. Wer festhängt, kippt oder im Wasser landet, wird außer Sicht neu gesetzt. Als festgefahren gilt nur, wer kräftig Gas gibt und trotzdem steht; Anfahren am Berg und Kriechen in der Schlange zählen nicht.

**Verwaltung.** 13 Autos je Free-Roam-Raum (`TRAFFIC_CARS`; Umgebungsvariable `TRAFFIC_CARS`, `0` = aus, in E2E-Läufen aus). Höchstens 32 Autos im Raum, Spieler gehen vor. Autos erscheinen und verschwinden nur außer Sicht: weiter weg als 330 m, oder mehr als 110 m und nicht im Blickfeld (75° je Seite). Kurz nach dem Erscheinen eines Spielers gilt stattdessen ein Mindestabstand von 45 m. Weit verstreute Spieler teilen sich die Autos. Ohne Spieler gibt es keinen Verkehr, in Party und Rennen nie.

**Netz und Client.** Verkehrsautos sind Mitglieder mit `BotSession` wie die Rennbots, mit `traffic: true` in `MemberInfo` und `CAR_TRAFFIC` im Snapshot. Der Client zeichnet sie wie fremde Autos, ohne Namensschild, auf dem Radar als kleinen blassen Punkt. Auf der Handy-Stufe sind nur die 5 nächsten bis 170 m sichtbar. Boost-Pads wirken auf Verkehrsautos nicht, auch nicht in der Vorhersage (`ignoreBoostPads`).

**Messwerte** (neue Physik, Bulli Bay, 5 simulierte Minuten, 2026-12-22, Entwicklungsrechner unter Last):

| Raum | Tick Mittel | Tick p99 | je Client |
| --- | --- | --- | --- |
| 1 Spieler, ohne Verkehr | 0,009 ms | 0,04 ms | 4,2 kB/s |
| 1 Spieler, 13 Autos | 0,068 ms | 0,20 ms | 14,2 kB/s |
| 4 Spieler, 13 Autos | 0,087 ms | 0,27 ms | 16,4 kB/s |
| 8 Spieler, 13 Autos | 0,136 ms | 0,40 ms | 19,4 kB/s |

Je Karte dreimal 20 simulierte Minuten mit 13 Autos und verschiedenen Startwerten: keine Berührung, kein Auto aufgegeben, im Mittel 38–49 km/h, längster Halt 22 s (rote Ampel), höchstens 0,52 m neben der Linie. Quer gemessen wurden Spitzen bis 0,55 g, weil Lenkkorrekturen zum Plan dazukommen.

**Prüfung aller Abbieger.** `tests/shared/traffic/turns.test.ts` fährt jede Verbindung jeder Kreuzung und jedes Wenden auf allen vier Karten, Abbieger mit allen fünf Klassen, geradeaus mit der längsten. Das sind 840 Verbindungen ohne Startwerte und ohne Zufall. Der Test verlangt mindestens 0,3 m zwischen Hülle und Collider und höchstens 0,6 m Abweichung von der Linie. Gemessen: mindestens 0,49 m (Wenden am Diner) und höchstens 0,52 m. Eine neue Karte mit einem Mast in der Kurve fällt damit sofort auf.

**Bremswege mit der neuen Physik.** Bei 72 km/h folgt ein Auto mit 29 m Abstand; bremst der Spieler davor mit 5–13 m/s², bleiben mindestens 5,5 m. An jeder Ampel und jedem Stoppschild steht die Stoßstange höchstens 0,3 m hinter der Linie.

**Grenzen.**

- Beschleunigt ein Spieler erst, wenn ein Auto schon abbiegt, kann es zur Berührung kommen.
- Ein Auto auf der Vorfahrtsstraße rechnet beim Geradeausfahren nicht mit Spielern, die ihm die Vorfahrt nehmen. Es bremst erst, wenn sie in seinem Weg sind. Kreuzt ein Spieler so ohne zu schauen, trifft es ihn in 5–10 % der Fälle (mit der alten Physik 5–9 %).
- Schert ein Spieler 8 m vor einem Auto ein und bremst voll, fährt es mit 2–3 m/s auf.
- Bei Rot biegt niemand rechts ab. Straßen mit Rampen haben keinen Verkehr.
- Ein Wrack in Sicht bleibt liegen, bis niemand hinsieht, oder nach 20 s, wenn kein Spieler näher als 70 m ist.
- Damit die Ampeln zum Server passen, verschiebt der Client beim Betreten des Raums die Shaderzeit. Wellen und Wind springen dabei einmal.

**Für die neue Physik.** Der Fahrer liest `steerLock`, `steerFalloff`, `wheelbase`, `brakeDecel`, `wheelRadius`, `colliderOffset` und `colliderRadius`. Ihre Bedeutung ist gleich geblieben, nur die Werte sind andere. Geändert hat sich eine Stelle im Fahrer: Der Pedalweg beim Bremsen folgt jetzt aus `brakeDecel` (`BRAKE_GAIN`), weil die neuen Autos mit 11–13 statt 18–24 m/s² bremsen. Alle Messwerte oben sind mit der neuen Physik entstanden.

### 5.2 Aktivitäten

**Aufbau.**

| Ort | Aufgabe |
| --- | --- |
| `src/shared/activities/` | Schema, Punkte und Sterne (`rules.ts`), Auswertung je Auto und Tick (`tracker.ts`), Kombo (`combo.ts`), Fahrer-Level und Freischaltungen (`progress.ts`), Anläufe entlang der Straße (`ways.ts`) und freier Boden (`ground.ts`) |
| `src/shared/maps/<map>/activities.json` | Orte und Schwellen je Karte. Nicht im `worldHash`, denn sie haben keine Kollision |
| `src/server/activities/RoomRecords.ts` | Beste Ergebnisse des Raums |
| `src/client/activities/` | Schilder, Radar, Einblendungen, Wegweiser (`target.ts`, `entries.ts`, `roadCost.ts`), Codex-Seite, Speicher |
| `tools/activities/`, `scripts/activities-calibrate.ts` | Prüfung der Orte, Probefahrten, Schwellen |

**Bestückung.** Je Aktivität drei Sterne. Ein Test prüft, dass jeder Ort auf befahrbarem, trockenem Boden liegt, erreichbar ist, mindestens 12 m Abstand zu einer Kreuzung hat und dass keine Straße mehr als 300 m ohne Aktivität hat.

| Karte | Blitzer | Tempozonen | Driftzonen | Sprünge | Zeitfahrten | Werbetafeln | Radkappen |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Bulli Bay | 17 | 10 | 10 | 11 | 12 | 30 | 41 |
| Alpenpass | 8 | 5 | 7 | 2 | 5 | 11 | 13 |
| Stunt-Forge | 5 | 2 | 4 | 5 | 2 | 8 | 12 |
| Logge-Forge | 10 | 6 | 6 | 12 | 5 | 16 | 22 |

**Neu auf Bulli Bay.** Die Orte aus 5.3 sind bestückt: Blitzer auf der Landebahn und der County Road, Tempozonen Mission Channel, Skyline Drive und Backridge Trail, Driftzonen Skyline Grade, Rattlesnake und Quarry Haul, Sprünge an `canal-leap`, `quarry-kicker` und `dune-leap`. Zeitfahrten führen über Flugplatz-Rattlesnake, County Road-Hafen, Küste, Knoll Cut, Backridge und einmal um die ganze Karte. Tafeln und Radkappen liegen unter anderem im Steinbruch, am Leuchtturm, im Rattlesnake Canyon, zwischen den Hangars und im Kanal unter dem Sprung. Gegen Leerlauf stehen Blitzer in der Mission Street und auf der County Road (Farm Straight), Tafeln am East Ranch Trail, am Backridge Trail und in den Wohnstraßen am Hang. Ziellos gefahren sind damit 5 % der Zeit Strecken von über 30 s ohne Ereignis (vorher 14 %), die längste dauert 64 s (vorher 114 s).

**Sterne.** `scripts/activities-calibrate.ts` fährt jede Aktivität mit allen fünf Klassen ohne Boost. Ein und zwei Sterne richten sich nach dem zweitlangsamsten Auto, drei nach dem besten. Mit einem anderen Auto braucht man dafür meist den Boost. Die Anteile stehen in `tools/activities/calibrate.ts`. Ein Sprung über eine Lücke nennt mit `clear` die kürzeste Weite, die hinüberreicht (`canal-leap` 31 m), darunter gibt es keinen Stern. In Driftzonen ist der erste Stern in Zehnern gesetzt und niedrig angelegt (18 % der Probefahrt). Die Driftwerte im Repo rechnen mit 15 % weniger Punkten, als die Probefahrt heute erreicht, wegen der geplanten Dämpfung beim Gegenlenken.

**Regeln.** Alles startet beim Durchfahren, ohne Taste. Blitzer und Zonen gelten in beiden Richtungen, außer mit `oneWay` (Rampe oder Boost-Pad im Weg). In der Driftzone geht die laufende Kette bei Wandkontakt verloren, das schon Gutgeschriebene bleibt. Ein Sprung zählt nur mit sauberer Landung. Der Flug endet, sobald ein Rad oder die Karosserie aufsetzt, ein Überschlag am Boden verdirbt die Landung und löscht die Kombo. Knapp vorbei ist ein Abstand unter 1,2 m zwischen den Karosserien, auch bei Verkehrsautos (`src/shared/traffic/nearMiss.ts`). Die Kombo verbindet Drift, Sprung, knappes Vorbeifahren, Windschatten und Topspeed und zahlt 2,5 s nach der letzten Aktion aus, ein Unfall löscht sie.

**Zeitfahrten.** Es läuft höchstens eine. Solange sie läuft, zünden fremde Starttore nicht, das eigene Starttor beginnt sie neu. Sie endet

- 10 s nach der Zeit für den ersten Stern,
- wenn das Auto 80 m weiter vom nächsten Tor weg ist als schon einmal,
- wenn es dem Tor 20 s lang nicht näher kommt.

Eine Straße darf zwischen zwei Toren höchstens 60 m vom nächsten Tor wegführen, das prüft `tools/activities/check.ts` (heute höchstens 47 m). Anzeige, Schilder und Radar lesen den Lauf aus `ActivityTracker.run`, der Server wertet mit derselben Klasse. Übersprungene Ticks zählt der Client mit, damit seine Uhr zu der des Servers passt.

**Driftzonen verlassen.** Neben der Fahrbahn gehören 6 m noch zur Zone. Wer weiter hinausrutscht, hat 4 s für den Rückweg („Back to the road“), Punkte gibt es dort nicht. Danach oder ab 25 m weiter draußen ist der Versuch vorbei. Reichen die Punkte, bleibt der erste Stern, mehr gibt es nur bis zum Ziel. Tempozonen warten nicht.

**Zufällig gestartet.** Voll zu sehen ist ein Versuch, wenn er beim Start das Ziel des Wegweisers war oder im Codex verfolgt wird. Sonst gilt:

- Eine Zeitfahrt ist bis zum zweiten Tor eine kleine Zeile mit Name und Uhr. Der Wegweiser bleibt stehen, das Radar zeigt das nächste Tor nicht, und wer abbiegt, bekommt keine Karte. Ab dem zweiten Tor gilt sie als gewollt.
- Eine Zone, in der man schon einen Stern hat, bleibt ebenso klein. Eine Driftzone wird groß, sobald man driftet. Eine Karte gibt es nur für ein Ergebnis.

Die Wertung ist davon nicht berührt, sie kennt den Wegweiser nicht.

**Meldungen.** Endet ein Versuch ohne Ergebnis, nennt eine kurze Karte den Grund: „Left the zone“, „Left the route“, „Time's up“ oder „Ended by the reset“. Eine Karte ohne Stern sagt zuerst, woran es lag („First star at 90 km/h“, „Rough landing“, „Slide through the bends“). Mit neuem Stern steht dort die nächste Freischaltung, wenn sie höchstens 3 Sterne entfernt ist („2 more stars: Surfboard“). Auf dem Handy steht nur dieser erste Teil. Quer ist nur Platz für eine Zeile neben dem Namen, dort ersetzt er die Art, die schon das Symbol zeigt.

**Wegweiser.** Eine Zeile nennt Ziel und Entfernung, die zweite, was der nächste Stern verlangt („Average 80 km/h for ★“, später „8 km/h faster for ★★“), und die Freischaltung, falls dieser eine Stern sie bringt. Die Schwellen stehen oben in `target.ts`.

- *Anlauf.* Jede Aktivität hat ein oder zwei Zufahrten (`entries.ts`): Blitzer 90 m, Zonen und Zeitfahrten 60 m entlang der Straße, Rampen gerade zurück über freien Boden, je nach Weite für den ersten Stern bis 141 m (wo der Platz fehlt ab 48 m). Die Zeile führt zum Anfang der Zufahrt und erst von dort zum Start. Wer mitten im Anlauf einer Rampe steht, wird zurückgeschickt, wer schnell genug ist, nicht. Ein Test springt alle Rampen aller Karten mit allen Autos vom Anlauf aus, ohne Boost: immer mindestens ein Stern.
- *Wahl.* Es zählt der Weg über die Straße in Fahrtrichtung (`roadCost.ts`), Abbiegen kostet 100 m, Wenden 500 m. Dazu kommen Aufschläge für Ziele hinter dem Auto, für zu nahe Ziele (unter 40 m + 6 s Fahrt), für schon gewonnene Sterne, für lange Zeitfahrten (2 m je Sekunde), für dieselbe Art wie zuletzt, für eine Art, die zuletzt keinen Stern brachte, und für alles, was in der letzten Minute an der Reihe war. Dieselbe Art kommt nicht dreimal hintereinander.
- *Bleiben.* Ein Ziel bleibt, bis es gestartet ist, seinen dritten Stern hat oder verfehlt ist: 2,5 s hinter dem Auto und 30 m weiter weg als schon einmal, oder 45 s lang nicht näher. Langsame Autos wenden vielleicht gerade, für sie steht die Uhr. Während einer Karte wird kein neues Ziel gewählt, das niemand lesen könnte.
- *Radar.* Das Ziel hat einen hellen Ring und bleibt am Rand stehen, ein Punkt zeigt den Anfang des Anlaufs.

Gemessen mit nachgebildeten Fahrern, vorher und nachher:

| | Bulli Bay | Alpenpass | Stunt-Forge | Logge-Forge |
| --- | --- | --- | --- | --- |
| Zielwechsel je Minute, ziellos | 12,8 → 4,4 | 6,2 → 1,4 | 2,6 → 1,0 | 5,9 → 1,5 |
| zurück zum eben verlassenen Ziel | 20 → 0 % | 31 → 0 % | 35 → 0 % | 53 → 0 % |
| längste Zeit mit Ziel hinter dem Auto | 6 → 6 s | 12 → 6 s | 38 → 5 s | 49 → 7 s |
| Ziel erreicht, der Zeile nach | 20 → 81 % | 23 → 70 % | 30 → 81 % | 23 → 64 % |
| Sterne in 5 min | 6,1 → 13,1 | 9,4 → 10,6 | 7,5 → 13,5 | 5,6 → 12,8 |
| davon in Minute 2 bis 5, je Minute | 1,0 → 2,6 | 1,6 → 2,1 | 1,6 → 2,8 | 0,9 → 2,4 |
| längste Zeit ohne neuen Stern (Median) | 186 → 67 s | 107 → 72 s | 117 → 92 s | 147 → 97 s |

**Freischaltungen.** Sechs weitere Lackfarben (Level 2, 4, 6, 8, 10, 13) und das Surfbrett auf dem Dach (Level 3, im Codex abnehmbar). Die acht bisherigen Farben bleiben frei. Das Surfbrett sehen auch die anderen: `setPaint`, `MemberInfo` und `playerUpdated` tragen das optionale Feld `surfboard`, der Binär-Snapshot ist unverändert. Der Client meldet es in jedem Raum neu.

**Raum-Rekorde.** Der Server wertet seine eigenen Autozustände aus, ein Client kann kein Ergebnis einsenden. Neue Rekorde gehen als ein Ereignis `activityRecord` an alle, wer dazukommt, erhält die Liste im `roomState` (`activityRecords`, nur wenn es welche gibt). Beides ist im Protokoll v8 additiv. Bots und Autos mit `CAR_TRAFFIC` zählen nie. Kosten: 1,5 µs je Tick bei 8 Autos. „Room record“ erscheint für ein eigenes Ergebnis nur, wenn ein weiterer Spieler im Raum ist oder der Rekord eines anderen fällt.

**Darstellung.** Schilder, Tafeln, Radkappen und Bodenlinien brauchen zusammen höchstens 4 Draw Calls und 4 700 Dreiecke auf dem Handy, 5 Draw Calls auf dem Desktop. Ferne Schilder wachsen im Shader, damit sie lesbar bleiben. Verdeckt ein Stamm oder eine Laterne das Schild, rückt es bis zu 12 m an der Straße entlang (`markerLayout.ts`).

**Speicher.** `localStorage`, Schlüssel `bulli-activities-v1`. Ist der Speicher gesperrt oder voll, gilt der Fortschritt für den Besuch. Sterne sinken nicht, wenn Schwellen neu gesetzt werden.

**Nach Änderungen an Physik oder Straßen.**

1. `npx tsx scripts/activities-calibrate.ts` fährt jede Aktivität mit jedem Auto und zeigt Vorschläge, `--write` trägt sie ein (alle Karten rund 3 Minuten, `--only=driftZone` nur eine Art).
2. `npx vitest run tests/tools/activities.test.ts tests/client/activities` prüft die Orte auf der neuen Karte.

Die Schwellen im Repo stammen aus der Vierrad-Physik (5.4). Nach der Änderung der Dämpfung die Driftzonen neu setzen (`--only=driftZone --write`), die Werte sollten sich dann kaum ändern.

**Grenzen.**

- Die Probefahrten nutzen einen einfachen Fahrer, von Hand sind die Schwellen nicht nachgefahren.
- `canal-leap`: Der Auslauf ist seit 5.8 frei, wer mit Stern landet und voll bremst, steht vor der ersten Wand. Wer ab 75 km/h zu kurz springt, landet auf dem Kai am Südufer (5.8).
- `quarry-kicker`: Wer von `quarry-haul` zu schnell in die Rutsche einbiegt, rutscht mit Bulli und Pickup seitlich ab.
- `dune-leap`: Der gerade Anlauf ist nur 55 m lang, mehr als etwa 80 km/h sind ohne Boost nicht zu erreichen.
- Driftzonen, erster bewusster Versuch ohne Übung (nachgebildeter Fahrer mit Handbremse): In Quarry Haul, Summit Switchback und Skyline Grade bringt nur etwa jeder zweite einen Stern, in den übrigen Zonen auf Bulli Bay drei von vier und mehr. Meist ist das Auto zu schnell für die erste Kehre.
- Der Weg zum Ziel ist nur gerechnet, nicht angezeigt. Der Pfeil zeigt in Luftlinie zum Anlauf. Kommt man über Kreuzungen, zeigt er kurz an der Straße vorbei.
- Wer ziellos fährt, hat das Ziel auf Bulli Bay ein Fünftel der Zeit im Rücken, je höchstens 7 s. Kürzer ginge es nur mit mehr als 5 Wechseln je Minute.
- Der Grand Tour folgt man zufällig recht leicht bis zum zweiten Tor, denn sie teilt sich die Bergstraße mit anderen Zielen. Danach verdeckt sie den Wegweiser, bis man sie 80 m weit verlässt.
- Die Grand Tour startet nicht, solange man dem Race to the Summit folgt, denn ihr Starttor liegt auf dessen Strecke.
- Der Koppelzaun am East Ranch Trail hat keine Kollision. Die Tafeln stehen dahinter auf der Weide.
- Rekorde gelten, solange der Raum besteht.
- Blitzer, Tempozone und Zeitfahrt rechnen auf Client und Server getrennt. Nach einer Korrektur der Vorhersage können Anzeige und Rekord um eine Stelle abweichen.

### 5.3 Karte Bulli Bay (mapVersion 5)

**Ziel.** Zwischen den alten Straßen lag viel leeres Hügelland. Jetzt führen dort Rundkurse, Abkürzungen und Sprünge hindurch. Das Netz wächst von 19 auf 25,8 km. Alle Knoten sind ebenerdig, es gibt weiterhin keine Brücken.

Koordinaten in m: +x Osten, +z Süden. Yaw 0 zeigt nach Süden, π/2 nach Osten.

#### Neue Orte

| Ort | Kanten | Verlauf (x, z) | Belag, Breite | Charakter |
| --- | --- | --- | --- | --- |
| Mission Channel | `channel-1` bis `channel-4`, `oak-creek` | (-553, 246) → (112, 268) → (274, 249) | Beton 9 m, danach Schotter 8 m | trockener Kanal am Südrand von Downtown, Vollgas, 0,83 km ohne enge Kurve |
| Granite Quarry | `quarry-haul`, Boden um (300, 245) | (587, 240) → (459, 236) | Schotter 8 m | freie Fläche auf y 15,5, Stufen im Fels, Rutsche von der Kante (458, 244) auf y 46,5 nach Westen hinab |
| Old Bay Airfield | `runway-1`, `runway-2`, `taxiway` | (-528, -382) → (-184, -382) | Asphalt 24 m | 344 m Landebahn, Vorfeld aus Beton um (-356, -326), zwei Hangars |
| Skyline Grade | `skyline-1` | (532, -744) → (230, -847) | Asphalt 11 m | Serpentinen bis Radius 16 m, 12 % Gefälle, Driftstrecke mit 30-60 km/h |
| Skyline Drive | `skyline-2`, `skyline-3` | (230, -847) → (-737, -895) | Asphalt 11 m | schnelle Bögen über dem Meer, 110-150 km/h |
| Rattlesnake Canyon | `rattlesnake` | (25, -525) → (196, -845) | Schotter 8 m | Schlucht, 15 % Steigung, 60-90 km/h |
| Backridge Trail | `backridge` | (890, 46) → (701, -777) | Schotter 8 m | hinter dem Grat zum Aussichtspunkt, drei Kuppen, 16 % |
| County Road | `county-1`, `county-2`, `foundry-south` | (-627, 846) → (-20, 802) → (540, 700) | Asphalt 9 m | Landstraße von der Steilküste zur Ranch, 100-150 km/h |
| Knoll Cut | `knoll-cut` | (650, 450) → (862, 420) | Erde 6 m | Abkürzung über den Hügel |
| Lighthouse Track | `light-track` | (-455, 620) → (-647, 663) | Sand 7 m | versteckt am Fuß der Klippe, endet am Leuchtturm |

Von weitem sichtbar sind die Hangars (-388, -291) und (-352, -291), zwei Lichtmasten am Flugplatz und der Wasserturm der Ranch (345, 765).

#### Rundkurse

Gefahren mit den Rennbots (mittel, je 8 Startwerte, bisherige Physik). Alle ohne Reset.

| Rundkurs | Länge | Bulli | Sport | Jeep |
| --- | --- | --- | --- | --- |
| Küste, Downtown, Canyon Road, Ridge Road, Skyline | 4,85 km | 142 s | 130 s | 141 s |
| Flugplatz, Chaparral, Coyote Trail, Rattlesnake, Küste | 3,16 km | 104-112 s | 95 s | 101 s |
| County Road, Oak Canyon, Hafen | 1,76 km | 56 s | 51 s | 55 s |
| Südküste, County Road, Wharf, Docks | 1,66 km | 59 s | 53 s | 58 s |
| Ranch, Knoll Cut | 1,08 km | 44 s | 39 s | 41 s |

`tests/shared/map/bulliBayRoads.test.ts` prüft, dass alle fünf geschlossen bleiben.

#### Freie Sprünge

Gerechnet als Wurfparabel mit 9,81 m/s² ohne Federung und Luftwiderstand. „Aufprall" ist die Geschwindigkeit senkrecht zum Boden.

| Sprung | Rampe (x, z), Richtung | Tempo | Weite | Aufprall |
| --- | --- | --- | --- | --- |
| `canal-leap`, über den Kanal, Anlauf auf der 3rd Avenue | (-310, 221), Süden (yaw 0) | 100-130 km/h | 35-55 m | 7-8 m/s |
| `quarry-kicker`, aus dem Steinbruch | (293, 246), Westen (yaw -π/2) | 80-130 km/h | 24-54 m | 7-9 m/s |
| `dune-leap`, die Dünen hinab | (-664, -586), Süden (yaw 0) | 60-130 km/h | 20-78 m | 6-10 m/s |
| `chaparral-flat`, versetzt | (-110, -656), Westen (yaw -π/2) | 60-130 km/h | 12-42 m | 4-7 m/s |

`canal-leap` verlangt Tempo. Die Rampe steht 2,5 m weiter nördlich als zuerst geplant und eben mit der Avenue, Sterne gibt es ab 31, 39 und 48 m. Bei 60 km/h landet das Auto im Kanal, ab 75 km/h auf dem Kai am anderen Ufer (5.8). `chaparral-flat` stand vorher bei (-146, -644). Dort endete der Flug mit echter Schwerkraft ab 110 km/h in einem Gegenhang.

#### Kuppen

Ab dem genannten Tempo wird das Auto bei 9,81 m/s² leicht. Die Kuppen wirken in beiden Richtungen.

| Kuppe | Station | Ort (x, z) | leicht ab |
| --- | --- | --- | --- |
| Skyline Drive | `skyline-3` 350 | (-152, -859) | 120 km/h |
| County Road West | `county-1` 555 | (-96, 796) | 122 km/h |
| County Road Ost | `county-2` 195 | (173, 791) | 120 km/h |
| Backridge Trail | `backridge` 70, 130, 372 | (889, -24), (879, -83), (852, -322) | 111 km/h (schärfste) |
| Canyon Road Ost | `canyon-8` 48 | (847, 53) | 99 km/h |
| Chaparral Trail | `chaparral-trail` 80, `chaparral-trail-1b` 45, 100 | (-140, -422), (-234, -499), (-276, -535) | 95 km/h |
| Küstenstraße | `pch-cliff-4` 118 | (-582, -486) | 91 km/h |

#### Erweiterungen des Kartenformats

Alle sind optional. Die drei anderen Karten backen byte-gleich.

| Feld | Datei | Wirkung |
| --- | --- | --- |
| `bank` {`run`, `surface`} | Profil in `roads.json` | flache, fahrbare Böschung neben der Straße, auf Wunsch befestigt |
| `terraces` | `base.json` | Stufen und Felsbänder in einem Polygon |
| `relief` | `base.json` | zusätzliche Rippen und Senken in einem Polygon |
| `rockSlope` | `base.json` | Neigung, ab der Fels erscheint |
| Tag `noTraffic` | Kante | der Verkehr legt dort keine Spuren an |
| Tag `noLots` | Kante | keine Gebäude an der Straße |
| `landing` | Sprung in `pois.json` | Länge der freigehaltenen Landezone in m (85-250, sonst 85) |
| `surface: concrete` | Region in `base.json` | befestigte Fläche außerhalb der Straßen |
| `solid` | Fläche in `roads.json` | Block auf dem Gelände, der Autos trägt und aufhält (5.8) |
| `markings.bends: 'solid'`, `center: 'solidWhite'` | Profil in `roads.json` | weiße Mittellinie, in Kurven durchgezogen (5.11) |

Wilde Pflanzen wachsen nicht auf Beton, Asphalt und Schotter. Palmen im Gehweg sind davon ausgenommen.

#### Hinweise für die Integration

- **Optik des Bodens.** Erledigt in 5.6: Betonzellen neben der Straße zeichnet der Client als Kanalböschung, Schotter hell und staubig.
- **Physik.** Kuppen und Sprünge sind für 9,81 m/s² geplant und mit der bisherigen Physik (15) gefahren. Nach dem Wechsel `tests/shared/sim/mapCrests.test.ts` und die Schwellen der Aktivitäten neu bestimmen.
- **Coyote Trail.** Die schnelle Kurve bergab ist jetzt weiter (Radius 144 statt 101 m). Der Käfer kam vorher in 11 von 16 Fahrten ab, jetzt in keiner, der Bulli noch in 2 von 16.
- **Bestenlisten.** Fünf Strecken haben eine neue `trackVersion`, ihre alten Geister gelten nicht mehr. Nur Downtown Loop ist unverändert.

### 5.4 Physik

**Modell.** Das Auto ist ein Starrkörper mit sechs Freiheitsgraden auf vier Rädern. Eigener Code in `src/shared/sim`, ohne Bibliothek, 60 Ticks mit je 4 festen Teilschritten.

| Datei | Aufgabe |
| --- | --- |
| `vehicle.ts` | Anlegen, Aufsetzen, Zurücksetzen, Reihenfolge eines Ticks |
| `rig.ts` | Arbeitswerte je Auto (Achsen, Trägheit, Räder). **Kein Zustand:** Alles darin folgt aus `VehicleState`, sonst wäre das Nachrechnen im Client nicht bitgleich |
| `suspension.ts`, `ground.ts` | Strahl je Rad entlang der Hochachse, Feder, Dämpfer (Druck 0,75, Zug 1,25), Anschlagpuffer, Stabilisator, Stufen |
| `tire.ts` | Längs- und Querschlupf mit gemeinsamem Reibkreis, Lastabhängigkeit, Raddrehzahl (implizit), Haltereibung im Stand |
| `drivetrain.ts` | Drehmoment, vier Gänge und Rückwärtsgang, Motorbremse, Sperre, Boost als Schub |
| `air.ts` | Luftwiderstand, Abtrieb, Lage im Sprung |
| `hull.ts` | Karosserie am Boden, Überschlag, Aufrichten |
| `assists.ts` | Lenkeinschlag, Gegenlenken, Schleuderschutz |
| `gameplay.ts` | Boost-Meter, Boost-Pads (schieben nur, wer höchstens 60° neben der Pfeilrichtung fährt oder steht), Reset |
| `collision.ts`, `contact.ts` | Wände und Auto gegen Auto: Kreismodell wie bisher, die Impulse wirken am Kontaktpunkt auf den Starrkörper |

**Getriebe.** Tasten und Daumen kennen nur Vollgas oder kein Gas. Früher schaltete das Getriebe beim Loslassen hoch und beim nächsten Gas wieder zurück: zwei bis drei Wechsel für 0,6 s ohne Gas, auf den Straßen wurde jeder vierte Wechsel sofort zurückgenommen. Jetzt gilt:

- **Gas zu:** Der Gang bleibt, bis die Drehzahlgrenze erreicht ist (`UP_SHUT`).
- **Hochschalten:** ab 76 % der Höchstdrehzahl bei wenig Gas (`UP_LIGHT`), ab 96 % bei Vollgas (`SHIFT_UP`). Beides liegt über der Schwelle zum Zurückschalten (74 %), mehr Gas macht einen Wechsel also nicht rückgängig.
- **In den ersten Gang** geht es erst unter 55 % seiner Höchstdrehzahl (`shiftDownSpeed`). Er ist so kurz, dass er sonst gleich wieder draußen wäre.

Das braucht keinen neuen Zustand. 0,6 s ohne Gas bringen höchstens einen Wechsel, zurückgenommen werden im Mittel 1–2 % (höchstens 10 % auf einer Straße), je Minute sind es 8–10 statt 16–25 Wechsel. 0–100 und Topspeed sind gleich. Der Preis: Vollgas aus 27–36 km/h im zweiten Gang braucht bis 72 km/h bis zu 0,28 s länger, und ohne Gas bremst der Motor zwischen 40 und 100 km/h stärker (1,0–1,6 statt 0,5–1,0 m/s²).

**Fahrhilfen.** Ab 3–6 m/s lenken die Räder nur so weit ein, wie die Reifen folgen. Rutscht die Hinterachse, drehen sie in die Fahrtrichtung. Gemessen wird der Schräglauf der **Hinterachse**, nicht der Schwimmwinkel am Schwerpunkt: Der liegt in einer engen langsamen Kurve schon ohne Rutschen bei 10°. ABS und Traktionshilfe sind Schlupfgrenzen im Reifen. `touch` hilft stärker als `standard`.

**Fangen mit Gegenlenken.** Wer mit Tasten gegenlenkt, hält 0,2–0,3 s zu lange. Früher schwang das Auto dann auf die andere Seite, der Käfer bei 115 km/h noch nach 8 s zwischen ±20°. Jetzt dämpft `stabilityYaw` die Schräglaufrate zusätzlich (`CATCH_DAMP`), solange gegen den Rutsch gelenkt wird. Der Anteil wächst stetig mit dem Lenkeinschlag, mit dem Schräglauf von vor `CATCH_LATE` = 0,2 s (5° bis 12°) und mit dem Quadrat des Tempos zwischen 16 und 28 m/s. Es zählt der ältere Schräglauf, weil der Fahrer auf ihn antwortet: So wirkt die Dämpfung auch noch, wenn das Auto gerade durch die Gerade schwingt. Darunter und bei gezogener Handbremse wirkt nichts: Die Drifts der engen Kurven gehören dem Spieler. Das Tempo der vollen Hilfe steht in der Klasse (`catchSpeed`). Beim Käfer sind es 22 statt 28 m/s, weil er nach der Handbremse am weitesten zurückschwingt: Zwischen 85 und 112 km/h ist er nach 1,8 s ruhig (Median, vorher 2,2–3,0 s), in vier von fünf Fällen nach 2,2 s (vorher bis 8 s). Bei allen Klassen kostet das zu viele Drift-Punkte (Typ 181: ein Viertel). Alle drei Werte haben Regler unter „Assists“.

Zeit außer Kontrolle auf der ganzen Straße in %, nachgebildeter Spieler mit 230 ms Reaktion, 16 Fahrten je Auto, vorher → nachher:

| | Bulli | Pritsche | 356 | Käfer | Typ 181 |
| --- | --- | --- | --- | --- | --- |
| County Road, Tasten, mit Gegenlenken | 12 → 1 | 2 → 0 | 30 → 7 | 32 → 3 | 21 → 2 |
| County Road, Tasten, ohne | 2 → 1 | 1 → 0 | 9 → 3 | 8 → 1 | 3 → 1 |
| County Road, Daumen | 5 → 1 | 0 → 0 | 22 → 4 | 21 → 1 | 12 → 1 |
| Skyline Drive, Tasten, mit Gegenlenken | 17 → 6 | 5 → 5 | 18 → 0 | 24 → 4 | 17 → 3 |
| Skyline Drive, Tasten, ohne | 5 → 6 | 4 → 4 | 7 → 0 | 7 → 1 | 4 → 3 |
| Skyline Drive, Daumen | 5 → 5 | 6 → 5 | 11 → 0 | 20 → 3 | 3 → 3 |
| nach Rechts-links bei 115 km/h unter 5° nach | 2,8 → 0,5 s | 0,3 → 0,3 s | 0,2 → 0,2 s | 8,7 → 0,3 s | 6,2 → 0,4 s |
| Punkte in den Drift-Zonen, beste Fahrweise | −4 % | −8 % | −13 % | −4 % | ±0 % |

**Hülle.** Die beiden Kollisionskreise enden vorn und hinten an den Stoßstangen der Modelle (auf 3 cm). `x, z` ist der Schwerpunkt, die Karosserie liegt davor oder dahinter: `bodyShift` ist ihre Mitte, `colliderOffset` der Abstand der Kreise davon. `hullReach` und `frontReach` geben die Reichweite. An den Ecken ist die Karosserie eckiger als die Kreise. Gegen glatte Seiten (Hauswand, Leitplanke) wölben sich die Kreise deshalb dorthin vor: `cornerReach` ist das Maß bei 45°, geradeaus und zur Seite ist es null. Das Modell steht bei schrägem Kontakt noch bis 0,06 m in der Wand (Typ 181: 0,14 m), vorher bis 0,18 m (0,29 m). Pfosten, Hausecken und die Stöße der Leitplanken treffen nur die Kreise, sonst hakt ein Auto beim Entlangschleifen an jedem Stoß ein.

**An der Wand.** Unter 6 m/s entlang der Wand lässt ihre Reibung mit dem Quadrat des Tempos nach (`WALL_SLIDE`). Sonst hält sie ein Auto fest, das sich mit Gas und Einschlag dagegenlehnt. Nach einem Aufprall 10° neben der Senkrechten ist die Pritsche nach 3,0 s frei (vorher nie), der Bulli nach 2,1 s (4,1 s), die anderen nach 1,2–2,1 s. Ganz senkrecht hilft nur der Rückwärtsgang.

**Reset.** Er führt auf die zuletzt befahrene Straße, wenn sie höchstens 100 m entfernt ist, sonst auf die nächste. `SimCar.lastRoad` merkt sie, nachgesehen wird nur beim Wechsel in ein anderes 4-m-Feld (`world.roadUnder`). Der Merker steht nicht im `VehicleState`: Die Vorhersage führt ihn im Verlauf mit wie den der Boost-Pads. So weit rutscht ein Auto am Skyline Drive höchstens den Hang hinunter; mit 60 m landete dort jeder siebte Reset auf der Straße unten.

**In der Luft.** Ohne Eingabe bleibt der Drehimpuls erhalten. Lenken dreht die Nase, mit Handbremse rollt das Auto, Bremsen senkt die Nase. Gas richtet das Auto an der Flugbahn aus, auch seitlich, sonst landet es nach einer schräg genommenen Kante quer.

**Überschlag.** Ein Auto kann umkippen und rutscht dann aus. Liegt es 1,5 s lang fast still auf der Seite oder dem Dach, richtet es sich sanft auf. Gelingt das nicht (eingeklemmt), wird es nach gut 4 s zurückgesetzt.

**Messwerte** (`npx tsx scripts/sim-drive.ts`, trockener Asphalt, Profil `standard`):

| | Bulli | Pritsche | 356 | Käfer | Typ 181 |
| --- | --- | --- | --- | --- | --- |
| 0–100 km/h | 7,6 s | 8,0 s | 5,1 s | 6,8 s | 7,3 s |
| Topspeed (Ziel) | 49,6 (50) | 46,7 (47) | 54,8 (55) | 47,8 (48) | 48,8 (49) m/s |
| mit Boost | 70 | 67 | 75 | 68 | 69 m/s |
| 100–0 km/h | 33,5 m | 33,8 m | 28,4 m | 31,5 m | 33,8 m |
| quer bei 20 / 40 m/s, Mittel | 0,99 / 1,09 g | 0,99 / 1,07 g | 1,20 / 1,32 g | 1,13 / 1,19 g | 1,03 / 1,11 g |
| Rollen in der Kurve bei 40 m/s | 8,6° | 4,4° | 2,7° | 5,6° | 6,7° |
| Rollen im harten Slalom | 11,3° | 5,5° | 3,2° | 6,6° | 7,2° |

Der Bulli bleibt in jeder Kurve und im Slalom auf den Rädern. Rutscht er quer gegen eine Stufe von 25 cm, kippt er etwa ab 10 m/s. Über einen Bordstein von 12 cm kippt bis 17 m/s kein Auto, bis 20 m/s nur Bulli und Pritsche in 4 % der Fälle. Auf 50 % Steigung steht jedes Auto still (unter 1 cm in 10 s).

**Kosten** (`npm run perf:sim`, 32 Autos je Tick, gleiche Last auf dem Rechner):

| | alte Physik | sim v3 |
| --- | --- | --- |
| Ebene | 0,076 ms | 0,30–0,35 ms |
| Bulli Bay, Mittel | 0,08–0,09 ms | 0,16–0,18 ms |
| Bulli Bay, p99 | 0,17–0,21 ms | 0,47–0,50 ms |

Mit den 3876 Hindernissen der heutigen Karte sind es auf Bulli Bay im Mittel 0,24–0,26 ms, p99 1,1–1,5 ms (Grenze 4 ms). Auf einem Handy ist das nicht gemessen.

**Netz.** Der Datensatz fremder Autos hat 38 statt 41 Byte (`COMPACT_BYTES`). `decodeRemoteState(car, out, params)` braucht die Parameter der Klasse und setzt die Raddrehzahlen so, dass die Räder mitrollen. Toleranzen (`MATCH`) und Bildausgleich umfassen `pitch` und `roll`. Über ±90° `pitch` springen die Euler-Winkel. Die Interpolation übernimmt dort die neue Lage, statt das Auto durch falsche Zwischenlagen zu drehen.

**Tests.** `rigidBody`, `suspension`, `tires`, `drivetrain`, `driving` und `handling` prüfen gegen unabhängige Rechnungen: Wurfparabel, Energie, Radlasten, Lastverlagerung, Bremsweg, Kippgrenze. `dynamics.test.ts` ist darin aufgegangen; der Test des Drift-Kicks entfällt, weil es den Kick nicht mehr gibt. Die Goldens sind neu erzeugt.

**Was andere Teile wissen müssen.**

- **Modell gegen Sim-Räder.** `x, z` ist der Schwerpunkt. Die Vorderachse der Sim liegt `cgFront · wheelbase` davor, die des Modells `z · MODEL_SCALE`. Damit die gezeichneten Räder auf den Sim-Rädern stehen, muss das Modell nach vorn (Bulli +0,12 m, Käfer +0,05 m) oder nach hinten (Pritsche −0,05 m, 356 −0,02 m, Typ 181 −0,10 m).
- **Autos von außen bewegen.** Wer `vx, vz` selbst setzt (Testhaken, Aufsetzen mit Tempo), ruft danach `matchWheels(state, params)` auf. Sonst stehen die Räder und das Auto bremst.
- **`driftKick`** meldet keinen Impuls mehr, sondern wie viel Boost der beendete Drift gebracht hat (0..1).
- **Entfernt:** `integrateForces`, `stepVertical`, `effectiveSuspension`, `driftKickTier`, `driftKickSpeed`, `supportHeight`.
- **Schwerkraft 9,81 statt 15.** Sprünge gehen weiter, scharfe Kuppen heben ab etwa 90 km/h ab. `G_TIRE`, `G_SLOPE` und `DRIVE_EXP` gibt es nicht mehr, Rennlinie und Fahrbarkeit rechnen mit `sim/limits.ts` (5.8).

**Rennen und Streckenprüfung** sind in 5.8 auf diese Physik abgestimmt.

### 5.5 Auto: Optik, Effekte, Kamera, Ton, Anzeigen

**Aufbau.** Der Client erfindet keine Bewegung mehr, `bodyMotion.ts` ist entfallen.

| Datei (`src/client/`) | Aufgabe |
| --- | --- |
| `vehicle/carPose.ts` | `CarPose`: Lage zwischen zwei Ticks (Quaternion, auch über ±90° Pitch), Bildausgleich, Federweg und Drehzahl je Rad, Ackermann, Längsversatz des Modells |
| `vehicle/CarModel.ts`, `GltfCarBody.ts` | `setPose(pose)` setzt Karosserie und vier Räder; Einfederung ist je Modell durch das Radhaus begrenzt |
| `world/drawnRoads.ts`, `vehicle/kerbRide.ts` | Höhe des gezeichneten Belags, Fahrt über den Bordstein |
| `vehicle/carLamps.ts`, `effects/lampGlow.ts` | Bremslicht, Rückfahrlicht, Blinker und ihr Schein |
| `effects/tyreEffects.ts`, `tyreMarks.ts`, `puffs.ts`, `carEffects.ts` | Spuren, Qualm, Staub, Gras, Schnee, Spritzer, Funken, Auspuff |
| `camera/ChaseCamera.ts`, `cameraModes.ts`, `cameraInput.ts`, `occlusion.ts` | Drei Ansichten, Umsehen, Sichtlinie |
| `effects/synth.ts`, `carSounds.ts`, `carAudio.ts` | Klangsynthese, Abbildung Fahrzustand auf Klang, Anschluss ans Spiel |
| `ui/speedoScale.ts`, `ui/hud.ts` | Drehzahlband und Gang, eigenes Instrument auf dem Handy |

**Modell auf den Sim-Rädern.** Der Versatz folgt aus Radstand, `cgFront` und den Radpunkten der GLB (`modelOffset`), es gibt keine Tabelle von Hand. `tests/client/drawnWheels.test.ts` prüft alle fünf Modelle gegen die Werte aus 5.4: Die Radmitten liegen längs höchstens 3 cm auseinander.

**Fremde Autos.** Im Snapshot stehen nur Lage, `rpm`, `gear` und `skid`. Die Räder stehen deshalb dort, wo der Boden unter der gezeichneten Lage ist (`probeWheels`), und ihre Drehzahl wird aus Tempo, `skid` und Pedalen geschätzt (`estimateWheelSpeeds`). Wer Effekte oder Ton für andere Autos braucht, nimmt `forEachRemoteCar` aus `net/remotes.ts`.

**Bordsteine.** In der Sim ist die Straße quer eben, der Gehweg ist nur 15 cm höher gezeichnet. Damit die Räder nicht im Beton stecken, hebt der Client das gezeichnete Auto an; die Sim erfährt davon nichts.

- Die Höhe liest `DrawnRoads` aus genau den Dreiecken, die `roadGeometry.ts` für die Meshes baut. Ecken, Einfahrten, Zebrastreifen und Plätze stimmen dadurch von selbst, eine zweite Rechnung gibt es nicht. Das 4-m-Raster entsteht beim Laden der Karte (Bulli Bay 34 ms, 4 MB).
- Jedes Rad steigt auf dem Bogen seines Radius über die Kante. Der Aufbau folgt auf seinen Federn in Höhe, Nicken und Wanken und schwingt einmal nach. Ist das Radhaus voll, nimmt das Rad den Aufbau mit.
- `rideKerbs` hebt die fertige `CarPose` vor `setPose` an. Kamera, Schatten, Leuchten, Staub, Funken und Spuren hängen an dieser Lage und passen deshalb ohne eigenen Code. Nur Spuren und Funken fragen zusätzlich `drawnGround`. `pose.airHeight` bleibt die Höhe über dem Boden der Sim.
- Es gilt für das eigene Auto, Mitspieler, Bots und Verkehr, ab 120 m Entfernung (Handy 70, Software 45) nicht mehr. Mauerkronen, die mehr als 0,3 m über dem Boden der Sim liegen, heben kein Auto an.
- Das eigene Auto meldet den Schlag in `events.kerb` (m/s). Daraus werden ein dumpfer Klang (höchstens alle 0,12 s, also je Achse einer) und ein Kamerastoß bis 1,6 cm (höchstens alle 0,4 s). Unter 0,25 m/s rollt das Rad still hinauf.
- 32 Autos kosten zusammen 0,02 ms je Bild (M5 Pro, Node).

**Effekte.** Zwei Draw Calls für alle Autos: ein Ringpuffer für Reifenspuren und ein Vorrat aus Billboards (480 Desktop, 220 Handy). Ohne Rauch und Spuren sind es keine. Der Schein der Rückleuchten liegt im selben Vorrat. Voll bedient werden die 10 nächsten fremden Autos (Handy 5), mit der Entfernung weniger. Nach dem Start wird nichts mehr je Bild angelegt.

**Kamera.** `V`, Y am Gamepad oder der Kameraknopf wechseln zwischen nah, weit und Motorhaube, die Wahl bleibt gespeichert (`bulli-camera`). Gedrückte Maus oder rechter Stick sehen sich um. Im Flug und beim Überschlag hält die Kamera ihre Richtung. Zäune und Leitplanken verdecken nichts (alle `segment`-Collider), Häuser schon. Bei `prefers-reduced-motion` entfallen Zittern und Neigen.

**Ton.** Alles ist beim Start berechnet, es gibt keine Aufnahmen: je Klasse acht Schleifen für den Boxer (vier Drehzahlen, mit und ohne Last), dazu Reifen, Untergrund, Wind, Poltern und Schläge. Von anderen Autos hört man die drei nächsten bis 80 m, mit Richtung und Dopplereffekt. Schaltet eine Klasse bei einer anderen Drehzahl, reicht `VehicleParams.redline`. `public/audio/engine.wav` wird nicht mehr geladen.

**Anzeigen.** Auf dem Handy ersetzt ein Feld mit Gang, km/h, Drehzahl und Boost die alte Boost-Leiste. Ein Drift lässt dort den Rahmen leuchten. Wo es und alle anderen Felder sitzen, steht in 5.9.

**Ansehen.** `npm run build && npx tsx scripts/carview.ts --out=<ordner> --port=<port>`, mit `--only=drive*` für Anfahren, Vollbremsung, Drift, Sprung und Überschlag in der echten Sim und mit `--traffic --only=traffic*` für Fahrten im Verkehr. `--only=kerb*` fährt über einen Bordstein und speichert jedes gezeichnete Bild an festen Stellen. `--fake` speist erfundene Werte für einzelne Lagen ein und gehört nicht zum Spiel; Ansichten, die es brauchen, entfallen sonst mit einem Hinweis.

### 5.6 Boden, Straßen, Pflanzen, Meer

**Aufbau.** Alles liegt in `src/client/world` und folgt aus den Kartendaten, keine Koordinate steht fest im Code. Eine geänderte Karte braucht also keine Nacharbeit.

| Datei | Aufgabe |
| --- | --- |
| `groundLayers.ts`, `groundMask.ts` | vier RGBA-Ebenen je Rasterpunkt, beim Aufbau berechnet: Oberflächen, Abstand zu Straßen und Wegen, freie Fläche, Feuchte, Baumkronen, Stadtboden, Wildnis, befestigte Böschungen |
| `groundGlsl.ts` | gemeinsame Funktionen für Bodenfarbe, Grün und Bewuchs. Gelände, Gras, Büsche und Straßenrand rufen dieselben auf, deshalb passt ein Büschel zu seinem Boden |
| `terrain.ts`, `terrainGrid.ts` | Ringe um die Kamera in 32 Sektoren, gezeichnet werden die sichtbaren |
| `roadGlsl.ts`, `roads.ts`, `chunkedMesh.ts` | Beläge und Markierungen; ein Draw Call je Belag, der Index nennt nur die Chunks im Blick. Leitplanken und Zäune nutzen dasselbe |
| `groundCover.ts`, `coverGlsl.ts` | Gras, Blumen, Büsche und Steine um die Kamera, im Vertex-Shader gesetzt: kein Speicher je Pflanze, kein Upload. Das eigene Auto drückt Gras nieder |
| `treeSpecies.ts`, `treeModels.ts`, `trees.ts` | sieben Baumarten in Hainen, nah als Modell, fern als zur Laufzeit gebackenes Bild aus acht Richtungen, dazwischen Überblendung |
| `sea.ts`, `seaGlsl.ts` | Wellen aus mehreren Richtungen, Brandung, Schaum um Pfähle |
| `tools/textures/landscape.py` | zeichnet die sieben neuen WebP-Texturen |

**Baum-Collider** kommen weiter aus `src/shared/map/plants.ts`. Position und Größe sind unverändert, nur die Art wählt der Client.

**Budget auf dem Handy** (Tier low, quer, mit Schatten; vorher ist der Stand ea83e71 ohne diesen Teil, je 13 Verkehrsautos):

| Ansicht | vorher | nachher |
| --- | --- | --- |
| Main Street | 153 Calls, 482 k Dreiecke | 114, 382 k |
| Pier, Blick in die Stadt | 166, 559 k | 118, 427 k |
| Main Street mit sieben weiteren Autos | 176, 497 k | 136, 397 k |

Fahrten entlang der Straßen ohne Verkehr: Bulli Bay höchstens 107 Calls und 392 k Dreiecke (90 Ansichten), Logge Forge 116 und 245 k (68 Ansichten).

**Bildzeit auf dem Desktop** (M5 Pro, 1600 × 900, kürzestes von 40 Bildern): Bulli Bay 3,2-4,4 ms statt 3,1-4,7 ms, Alpen Pass 3,2-4,3 statt 3,3-4,7 ms, Stunt Forge 3,1-4,1 statt 3,5-5,9 ms, Logge Forge 3,1-4,7 statt 2,8-4,2 ms. Einzelne Ansichten im Gelände kosten bis zu 0,8 ms mehr, weit überblickende sind bis zu 2,6 ms schneller. Auf einem echten Handy ist nichts gemessen.

**Hinweise für die Integration**

- **Zweite Kamera.** Wer die Welt aus einer anderen Kamera zeichnet (Spiegelung, Umgebungsbild, Schattenkaskaden), muss vorher `MapWorld.update(camera)` für sie aufrufen. Gelände, Straßen und Pflanzen enthalten nur, was die letzte Kamera sieht.
- **Schatten.** Gelände und Straßen werfen keine Schatten. Bäume, Palmen, Leitplanken und Kit-Zellen legen nur nahe oder gröbere Teile in die Schattenkarte (`onBeforeShadow`). Ein eigener Schatten-Pass muss diese Aufrufe erhalten.
- **Licht.** Die Farben sind als Albedo gewählt (Asphalt 0,08-0,15, trockenes Gras 0,2-0,3) und nicht gegen den warmen Dunst angehoben.
- **Lücke in der Karte.** Behoben: Die Kanalböschung bei `canal-leap` ist in der gebackenen Oberfläche jetzt Beton.

### 5.7 Licht, Himmel, Nachbearbeitung

Beschrieben in [`docs/world-look.md`](world-look.md) („Licht, Himmel und Nachbearbeitung“), hier Aufbau und Hinweise.

**Prinzip.** Uhrzeit und Luft der Karte sind die einzigen Eingaben. Daraus folgen Sonne, Himmel, Umgebungslicht, Dunst, Belichtung und Lampen, es gibt keine Farbwerte je Karte.

| Datei | Aufgabe |
| --- | --- |
| `src/shared/map/daylight.ts` | Uhr aus dem Server-Tick, Sonnenbahn |
| `render/atmosphere.ts`, `daylight.ts` | Himmel als Tabelle, Belichtung, Dämmerung, blaue Stunde, Mond |
| `render/sky.ts`, `skyShader.ts`, `environment.ts` | Himmelskuppel mit Wolken, Umgebungsbild in vorberechneten Stufen |
| `render/look.ts` | gemeinsame Uniforms, Dunst, Tonkurve |
| `render/shadows.ts` | nahe und ferne Schattenkarte in einer Textur |
| `render/nightLights.ts`, `kitGlass.ts` | Laternen, Scheinwerfer, Fenster, Schaufenster |
| `render/post/` | Umgebungsverdeckung, Bloom, Bewegungsunschärfe, Tonkurve; nur Desktop |
| `assets/carMaterials.ts` | Lack, Chrom, Glas, Lampen der Autos |

**Uhr.** Im Free Roam dauert ein Tag 24 Minuten und ist für alle gleich, weil er am Tick des Raums hängt. Rennen, Party und Menü haben die feste Stunde der Karte.

**Stufen.** Desktop mit allem, Handy ohne Nachbearbeitung und ohne ferne Schattenkarte, Software ohne Lampen und Wolken. „Graphics“ im Einstellungsmenü: Auto, High, Medium (Handy-Stufe), Low ([`docs/ui.md`](ui.md) 7).

**Hinweise für die Integration**

- **Uniforms.** `WORLD_UNIFORMS` ist erweitert, nichts ist umbenannt: `uLamps`, `uNight`, `uShade`, `uSkyLight`, `uSkyShare`, `uGlowDir`, `uFogSpread`. Material, das nicht über `patchWorldMaterial` läuft, bekommt `uSkyShare` nicht und wird in der Dämmerung dunkler als sein Nachbar.
- **Reihenfolge.** `installGrade`, `patchNightLights` und die Schatten ändern Shader-Bausteine von three. Sie müssen laufen, bevor das erste Material kompiliert wird (`setupLighting`).
- **Ferne Schatten.** `KeyShadows` findet die Stadt an den Meshnamen `kit-` und `kit-0:`. Es ist der Schatten-Pass von three, `onBeforeShadow` und `onAfterShadow` laufen in beiden Karten. Bäume werfen Schatten bis `SHADOW_REACH` (145 m).
- **Zweite Kamera.** Dieser Teil zeichnet die Welt aus keiner zweiten Kamera, das Umgebungsbild entsteht allein aus dem Himmel.
- **Leuchtende Farben.** Emission nur so hell wie nötig: Die Tonkurve bleicht reine, helle Farben, aus Rot wird erst Orange, dann Rosa. Additive Effekte mischen im HDR-Ziel lineares Licht (`#ifdef TONE_MAPPING`, `activePost()`).
- **Nachtfarben.** Bei Mondlicht verlieren dunkle Flächen Farbe. `BULLI_NIGHT_COLOR` (0 bis 1) sagt, wie viel ein Material behält; Autos behalten drei Viertel.

### 5.8 Rennen und Bots

**Grenzen des Autos.** `src/shared/sim/limits.ts` rechnet aus den `VehicleParams`, was ein Auto je Tempo, Belag und Steigung schafft: Querbeschleunigung, Bremse, Antrieb. Rennlinie, Fahrbarkeit und Kartenprüfung nutzen dieselben Funktionen, eigene Zahlen haben sie nicht mehr. `npx tsx scripts/sim-drive.ts --only=limits` misst sie in der Sim nach: Kurven 0,90-1,12 der Rechnung, Bremse ±5 %, Antrieb ±0,7 m/s², auf Asphalt, Schotter, Sand und Eis. Die Rennlinie plant mit 0,85 des Kurvengrips und 0,8 der Bremse.

**Ideallinie.** `drivingLine.ts` misst den Platz neben der Straßenmitte (Belag, Wände, Rampen) und legt außen-innen-außen hinein. Liegt eine Kurve auf einer Kuppe, die dem Auto mindestens 30 % seines Gewichts nimmt, plant der Bot mit der Last, die den Reifen bleibt. Sonst bremst der Plan vor Kuppen nur, wenn die Strecke innerhalb der nächsten 0,9 s Flug abbiegt (vorher 0,6 s, mit 9,81 fliegt ein Auto länger). Die leichten Bots nutzen von der Ideallinie 30 %, die mittleren 70 %, die schweren alles.

**Stufen.** Sie unterscheiden sich in Tempo (0,82, 0,92 und 0,98 des Plans), Linie, Blick voraus, Ruhe am Lenkrad, Reaktionszeit und Start. Boost, Windschatten und Handbremse nutzen mittel und schwer. Allein auf der Strecke ist leicht 9 bis 15 % langsamer als mittel und mittel 2 bis 10 % langsamer als schwer.

**Kein Gummiband.** Vor dem Start gleicht das Feld drei Viertel des Klassenunterschieds aus (`CLASS_LEVELLING`), dazu kommt eine Tagesform von ±1,5 %. Danach ändert sich das Tempo nur noch langsam und zufällig (±1,5 bis ±4 %) und nie nach dem Abstand zu anderen.

**Pläne.** Linie, Tempoprofil und Ausgleich rechnet `botPlans.ts` je Strecke, Stufe und Auto nur einmal, für ein Feld aus einem Spieler und Bots schon beim Serverstart (`prepareTracks`, rund 1 s). Rechnet jeder Bot im Tick des Countdowns selbst, stehen alle Rooms bis zu 14 ms still, bei vielen Starts zugleich über 90 ms.

**Verkehr im Rennen.** Bots überholen auf der näheren freien Seite mit 3,3 m Abstand von Mitte zu Mitte und ziehen rechtzeitig heraus. Ist kein Platz, folgen sie und bremsen, statt aufzufahren. Wer mehr als 2 m neben seine Linie gerät, fährt in Kurven nach dem langsameren Plan der Straßenmitte.

- **Kontaktgeister** sind kein Hindernis, wenn der Bot vorbei ist, bevor sie wieder fest werden (Start, Reset). Idle-, Lag- und Renngeister sieht er gar nicht.
- **Schräg und quer stehende Autos** bekommen den Platz ihrer Hülle quer zur Straße, quer 4,5 statt 3,3 m.
- **Ein stehendes Auto** zählt dort, wo die eigene Linie es trifft, und geht vor Autos, die ebenfalls vorbeifahren. Der Bot fährt höchstens 18 m/s schneller vorbei als das Auto. Fehlt der Platz, schiebt er sich mit 5 m/s vorbei, statt auf einen Reset zu warten.

**Handbremse.** Nur in Kehren unter 14 m Radius auf festem Belag, höchstens 10 Ticks. Mehr davon kostete im Versuch 1 bis 2,5 % Zeit, auf losem Boden brachte sie nie etwas.

**Ende des Startgeists.** Wer 3 s nach Grün noch in einem anderen Auto steckt, bleibt Geist, bis 0,2 m Luft sind, höchstens 3 s länger. Server und Vorhersage rechnen das mit derselben Funktion (`raceGhostFloor`).

**Start.** Nach 5 s liegt ein perfekter Start 5 bis 7 m vor einem normalen, ein zu früher 5 bis 7 m dahinter. `launch.ts` blieb deshalb unverändert.

**Zeiten allein auf der Strecke** (Sekunden, Median aus 3 Startwerten, `npx tsx scripts/race-sim.ts --solo --seeds=3`):

| Strecke | Stufe | Bulli | Pritsche | Sport | Käfer | Jeep | Resets |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `downtown-loop` | leicht | 180,3 | 182,1 | 163,1 | 173,2 | 179,1 | 0 |
|  | mittel | 164,4 | 166,9 | 148,5 | 158,9 | 163,5 | 0 |
|  | schwer | 157,4 | 159,2 | 141,6 | 151,8 | 156,9 | 0 |
| `coast-sprint` | leicht | 79,3 | 80,4 | 72,2 | 77,2 | 79,6 | 0 |
|  | mittel | 70,8 | 71,6 | 64,1 | 69,0 | 71,4 | 0 |
|  | schwer | 68,6 | 69,4 | 62,9 | 66,9 | 69,1 | 0 |
| `hill-sprint` | leicht | 101,1 | 102,4 | 89,1 | 96,8 | 100,1 | 0 |
|  | mittel | 91,6 | 93,9 | 81,2 | 88,3 | 91,1 | 0 |
|  | schwer | 89,1 | 91,2 | 78,9 | 86,1 | 88,9 | 0 |
| `harbor-circuit` | leicht | 213,8 | 215,0 | 197,5 | 205,5 | 209,5 | 0 |
|  | mittel | 190,3 | 191,5 | 172,4 | 183,4 | 186,4 | 0 |
|  | schwer | 177,3 | 178,5 | 159,5 | 170,4 | 174,5 | 0 |
| `dune-rally` | leicht | 115,6 | 115,6 | 107,7 | 110,2 | 105,0 | 0 |
|  | mittel | 105,5 | 104,4 | 95,3 | 98,9 | 94,0 | 0 |
|  | schwer | 100,0 | 100,1 | 91,0 | 95,0 | 89,6 | 0 |
| `grand-tour` | leicht | 227,4 | 229,9 | 207,7 | 219,2 | 222,7 | 0 |
|  | mittel | 205,9 | 208,6 | 185,6 | 199,4 | 201,5 | 0 |
|  | schwer | 196,2 | 198,2 | 176,4 | 189,3 | 191,5 | 0 |
| `alpen-touge-descent` | leicht | 207,8 | 209,7 | 188,6 | 200,6 | 206,3 | 0 |
|  | mittel | 183,3 | 185,3 | 166,4 | 177,1 | 182,2 | 0 |
|  | schwer | 171,1 | 173,5 | 153,7 | 165,3 | 170,3 | 0 |
| `gipfel-climb` | leicht | 162,1 | 164,5 | 146,6 | 156,2 | 158,0 | 0 |
|  | mittel | 145,9 | 148,3 | 131,3 | 140,7 | 142,6 | 0 |
|  | schwer | 137,7 | 140,3 | 123,9 | 132,6 | 134,8 | 0 |
| `frozen-lake-drift` | leicht | 248,3 | 251,0 | 233,7 | 241,1 | 229,0 | 0 |
|  | mittel | 218,2 | 220,2 | 204,9 | 211,5 | 200,9 | 0 |
|  | schwer | 198,4 | 199,6 | 185,8 | 191,7 | 183,1 | 0 |
| `quarry-rallycross` | leicht | 286,9 | 288,2 | 260,9 | 276,7 | 277,3 | 0 |
|  | mittel | 256,3 | 258,2 | 233,4 | 247,2 | 247,4 | 0 |
|  | schwer | 241,3 | 243,4 | 219,4 | 233,1 | 233,5 | 0 |
| `bowl-sprint` | leicht | 102,7 | 103,1 | 93,4 | 99,2 | 99,0 | 0 |
|  | mittel | 93,4 | 93,8 | 84,8 | 89,8 | 89,8 | 0 |
|  | schwer | 89,4 | 90,4 | 81,3 | 86,5 | 86,0 | 0 |
| `forge-grand-circuit` | leicht | 246,6 | 250,3 | 222,0 | 238,1 | 246,0 | 0 |
|  | mittel | 223,8 | 226,9 | 200,0 | 216,1 | 223,0 | 0 |
|  | schwer | 212,6 | 215,8 | 189,1 | 206,1 | 212,2 | 0 |
| `arcade-dash` | leicht | 200,0 | 202,3 | 178,6 | 192,0 | 199,3 | 0 |
|  | mittel | 180,3 | 183,9 | 161,9 | 174,1 | 179,9 | 0 |
|  | schwer | 169,1 | 171,7 | 152,0 | 163,6 | 168,8 | 0 |
| `ramsen-summit-sprint` | leicht | 121,3 | 123,0 | 109,5 | 116,7 | 120,4 | 0 |
|  | mittel | 110,1 | 112,3 | 98,0 | 106,5 | 109,7 | 0 |
|  | schwer | 103,8 | 106,0 | 92,8 | 100,7 | 103,8 | 0 |

**Volles Feld** (Mittel je Rennen, 12 Startwerte je Zeile, `npx tsx scripts/race-sim.ts --level=easy,medium,hard --seeds=12`). Die Spalten 2. und Letzter nennen den Abstand zum Sieger in Sekunden. Duell ist der Anteil des Rennens, in dem die ersten beiden höchstens eine Sekunde trennt. Wand zählt Treffer ab 3 m/s, Auffahren zählt Stöße von hinten ab 2 m/s, beides für alle sechs Autos zusammen.

| Strecke | Stufe | Sieger | 2. | Letzter | Führungswechsel | Überholen | Duell % | Resets | Wand | Auffahren | DNF |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `downtown-loop` | leicht | 182,2 | 3,5 | 10,3 | 1,1 | 8,4 | 21 | 0,00 | 0,08 | 1,58 | 0 |
|  | mittel | 164,6 | 2,9 | 10,4 | 0,5 | 8,1 | 16 | 0,00 | 0,42 | 1,08 | 0 |
|  | schwer | 157,7 | 3,1 | 9,5 | 0,7 | 5,9 | 15 | 0,00 | 0,25 | 0,67 | 0 |
| `coast-sprint` | leicht | 80,9 | 1,6 | 5,7 | 0,7 | 4,9 | 62 | 0,00 | 0,42 | 0,92 | 0 |
|  | mittel | 71,2 | 1,7 | 6,8 | 0,8 | 4,6 | 56 | 0,00 | 0,42 | 0,75 | 0 |
|  | schwer | 68,5 | 1,4 | 5,8 | 0,4 | 5,7 | 72 | 0,00 | 0,42 | 0,58 | 0 |
| `hill-sprint` | leicht | 102,6 | 1,7 | 6,9 | 0,5 | 4,3 | 37 | 0,00 | 0,00 | 1,00 | 0 |
|  | mittel | 91,8 | 1,3 | 6,7 | 0,8 | 4,4 | 48 | 0,00 | 0,08 | 0,50 | 0 |
|  | schwer | 89,2 | 1,2 | 5,9 | 0,3 | 6,3 | 50 | 0,00 | 0,00 | 0,83 | 0 |
| `harbor-circuit` | leicht | 216,5 | 2,4 | 10,4 | 1,3 | 14,3 | 15 | 0,08 | 0,00 | 2,83 | 0 |
|  | mittel | 190,1 | 2,1 | 8,7 | 0,5 | 8,5 | 11 | 0,00 | 0,00 | 1,08 | 0 |
|  | schwer | 177,4 | 1,7 | 7,7 | 0,5 | 7,5 | 18 | 0,00 | 0,00 | 0,58 | 0 |
| `dune-rally` | leicht | 116,4 | 2,9 | 10,2 | 1,3 | 9,3 | 22 | 0,00 | 0,00 | 1,00 | 0 |
|  | mittel | 103,1 | 3,3 | 9,7 | 0,8 | 8,3 | 17 | 0,00 | 0,00 | 0,50 | 0 |
|  | schwer | 98,3 | 2,8 | 11,0 | 0,6 | 8,3 | 17 | 0,00 | 0,08 | 0,50 | 0 |
| `grand-tour` | leicht | 231,0 | 3,0 | 10,0 | 1,8 | 11,6 | 26 | 0,00 | 0,08 | 1,92 | 0 |
|  | mittel | 206,0 | 2,7 | 9,9 | 1,1 | 10,8 | 31 | 0,00 | 0,08 | 1,33 | 0 |
|  | schwer | 196,3 | 2,7 | 9,8 | 0,6 | 10,3 | 19 | 0,00 | 0,00 | 1,00 | 0 |
| `alpen-touge-descent` | leicht | 211,4 | 2,3 | 8,9 | 1,8 | 12,7 | 31 | 0,00 | 0,00 | 1,58 | 0 |
|  | mittel | 183,9 | 2,5 | 8,1 | 0,3 | 10,7 | 16 | 0,00 | 0,00 | 1,33 | 0 |
|  | schwer | 173,3 | 1,4 | 7,0 | 0,7 | 9,8 | 41 | 0,00 | 0,58 | 1,67 | 0 |
| `gipfel-climb` | leicht | 165,2 | 2,6 | 9,3 | 1,4 | 8,5 | 22 | 0,00 | 0,17 | 2,25 | 0 |
|  | mittel | 146,5 | 2,4 | 9,6 | 1,0 | 8,8 | 15 | 0,00 | 0,17 | 1,50 | 0 |
|  | schwer | 137,5 | 3,6 | 11,2 | 0,8 | 9,0 | 18 | 0,00 | 0,00 | 1,92 | 0 |
| `frozen-lake-drift` | leicht | 254,4 | 3,3 | 13,0 | 0,0 | 3,6 | 9 | 0,00 | 0,00 | 0,67 | 0 |
|  | mittel | 220,4 | 2,8 | 13,2 | 0,3 | 4,9 | 17 | 0,00 | 0,00 | 0,92 | 0 |
|  | schwer | 203,1 | 3,2 | 14,7 | 0,2 | 4,8 | 20 | 0,00 | 0,00 | 0,75 | 0 |
| `quarry-rallycross` | leicht | 290,7 | 3,4 | 9,8 | 0,5 | 5,2 | 24 | 0,00 | 0,00 | 1,58 | 0 |
|  | mittel | 255,5 | 2,3 | 8,5 | 0,4 | 5,2 | 35 | 0,00 | 0,00 | 1,25 | 0 |
|  | schwer | 241,6 | 2,8 | 8,9 | 0,6 | 4,9 | 23 | 0,00 | 0,00 | 0,33 | 0 |
| `bowl-sprint` | leicht | 104,3 | 1,4 | 6,2 | 0,8 | 8,3 | 39 | 0,00 | 0,00 | 2,50 | 0 |
|  | mittel | 93,1 | 1,2 | 5,5 | 0,3 | 4,8 | 58 | 0,00 | 0,00 | 0,67 | 0 |
|  | schwer | 89,6 | 1,4 | 6,0 | 0,4 | 4,9 | 68 | 0,00 | 0,00 | 0,92 | 0 |
| `forge-grand-circuit` | leicht | 250,0 | 2,9 | 8,9 | 0,5 | 4,8 | 30 | 0,00 | 0,00 | 1,33 | 0 |
|  | mittel | 222,5 | 2,3 | 7,0 | 0,6 | 6,1 | 25 | 0,00 | 0,00 | 1,83 | 0 |
|  | schwer | 212,3 | 1,3 | 6,7 | 0,7 | 5,5 | 63 | 0,00 | 0,00 | 0,58 | 0 |
| `arcade-dash` | leicht | 201,4 | 3,1 | 10,4 | 0,5 | 9,4 | 19 | 0,00 | 0,42 | 1,33 | 0 |
|  | mittel | 180,0 | 2,6 | 11,0 | 0,3 | 9,1 | 17 | 0,00 | 0,08 | 1,83 | 0 |
|  | schwer | 169,5 | 2,4 | 10,5 | 0,4 | 9,3 | 11 | 0,00 | 0,33 | 1,83 | 0 |
| `ramsen-summit-sprint` | leicht | 123,4 | 1,8 | 7,1 | 1,6 | 9,5 | 34 | 0,00 | 0,00 | 1,33 | 0 |
|  | mittel | 110,6 | 1,6 | 7,4 | 0,9 | 8,5 | 31 | 0,00 | 0,00 | 1,25 | 0 |
|  | schwer | 104,0 | 1,7 | 8,4 | 0,5 | 8,5 | 32 | 0,00 | 0,08 | 1,08 | 0 |

In diesen 504 Rennen kamen alle Autos ins Ziel, eins brauchte einen Reset. Der härteste Stoß hatte 10,9 m/s.

**Stehende Autos.** Je 168 Rennen (4 Startwerte, alle Strecken und Stufen). „Spieler steht“ heißt: Er fasst nach Grün 10 s lang nichts an (`--stand=10`). „Auto quer“ heißt: Es steht das ganze Rennen quer auf der Spur der Bots, bei 30, 50 und 70 % der Strecke (`--across=0.5`). Vorher ist der Stand vor diesen Regeln mit derselben Physik.

| Fall | Messwert | vorher | jetzt |
| --- | --- | --- | --- |
| Spieler steht | letzter Bot 50 m gefahren, Mittel (ohne stehenden Spieler 5,8 s) | 9,8 s | 5,8 s |
|  | Resets | 6 | 0 |
| Auto quer | Zeitverlust je Bot bei 30 / 50 / 70 % | 2,5 / 5,8 / 2,0 s | 1,1 / 3,2 / 1,1 s |
|  | härtester Stoß in das Auto | 27,5 / 18,0 / 27,6 m/s | 10,8 / 14,4 / 7,0 m/s |
|  | im Mittel je Strecke und Stufe | 13,8 / 12,1 / 15,3 m/s | 4,7 / 3,3 / 2,9 m/s |
|  | Resets | 47 / 146 / 30 | 4 / 7 / 1 |

**Strecken.** Mit den längeren Zeiten sind einige Rennen kürzer geschnitten. Geänderte Strecken haben eine neue `trackVersion`, alte Geister gelten dort nicht mehr.

| Strecke | Änderung | Grund |
| --- | --- | --- |
| `coast-sprint` | zweite Rampe von `ocean-5` 55 auf `ocean-4` 45 | Landung lag zu dicht vor einer Kurve |
| `hill-sprint` | erste Rampe 2 statt 2,2 m hoch | dasselbe |
| `quarry-rallycross` | 2 statt 3 Runden | ein Rennen dauerte über 6 Minuten |
| `forge-grand-circuit` | 1 statt 3 Runden | eine Runde dauert über 3,5 Minuten |
| `alpen-touge-descent`, `arcade-dash`, `ramsen-summit-sprint` | je eine Rampe der Karte fehlt im Rennen | sie steht mit der hohen Kante gegen die Fahrtrichtung (`rampBlocksTrack`), der Client blendet sie aus |
| `dune-rally` | `minCornerSpeed` 25 statt 30 | die engste Kehre hat 6,7 m Radius, Bulli, Pritsche und Jeep fahren dort mit der üblichen Reserve rund 27 km/h |

**Prüfregeln.** Die freie Landezone ist 85 statt 60 m lang (`JUMP_LANDING`), denn mit 9,81 m/s² fliegt ein Auto bei 130 km/h weiter. Für sieben Kanten auf Bulli Bay steht in `roads.json` ein eigenes `designSpeed` (`pch-south-1` 55, `beach-trail` und `beach-trail-2` 25, `quarry-haul` 30, `skyline-1` 35, `skyline-2` 60, `backridge` 40 km/h). Diese Kurven sind gewollt eng. **Keine Straße wurde verschoben.**

**Rampen im Gelände.** Der Bake ebnet den Anlauf vor Sprungrampen (`BAKE_VERSION` 6). Vorher lag vor `harbor-yard` eine Kante im Weg.

**Canal Leap.** Gemessen mit allen fünf Autos bei 50 bis 170 km/h, fünf Spuren und drei Richtungen. Nach der Landung bleibt das Gas noch 230 ms stehen, dann folgt die Vollbremsung. Die erste Stelle mit weniger als 14 m Breite liegt 222 m hinter der Rampenkante.

| | Bulli | Pritsche | Sport | Käfer | Jeep |
| --- | --- | --- | --- | --- | --- |
| Stillstand spätestens nach, 1 Stern (m) | 93 | 108 | 104 | 98 | 84 |
| 2 Sterne | 121 | 126 | 104 | 115 | 110 |
| 3 Sterne | 190 | 186 | 173 | 178 | 167 |
| Überschläge ohne Stern bei 82-98 km/h, vor dem Kai | 37 von 180 | 35 von 180 | 22 von 165 | 17 von 165 | 3 von 180 |

Mit Stern traf keine Fahrt eine Wand, 11 überschlugen sich trotzdem (Pritsche 2, Sport 4, Käfer 5).

**Kai gegen zu kurze Sprünge.** Die Südböschung lenkt ein Auto mit 80-95 km/h nach oben um. Es verlässt ihre Kante mit rund 8 m/s Steigen und dreht sich in diesem zweiten Flug aufs Dach, auch bei nur 22° Neigung. 65 Böschungsprofile im Raster ließen in der schlechtesten Klasse mindestens 23 % kippen, mit einer Ausnahme: einer fast senkrechten Front mit ebener Fläche dahinter. Deshalb steht jetzt ein ebener Kai auf der Böschung (`canal-quay` in `roads.json`, x -334 bis -286, z 252,1 bis 266, Oberkante 7,8 m). Gemessen von 50 bis 103 km/h in Schritten von 1 km/h, neun Fahrten je Auto und Tempo. Fahrten, die schon seitlich von der Stahlrampe fallen, zählen nicht mit:

| Umgekippt | Bulli | Pritsche | Sport | Käfer | Jeep |
| --- | --- | --- | --- | --- | --- |
| 80-95 km/h vorher | 58 % | 46 % | 25 % | 49 % | 27 % |
| 80-95 km/h jetzt | 0 % | 0 % | 0 % | 0 % | 0 % |
| 50-103 km/h vorher | 23 % | 15 % | 8 % | 17 % | 8 % |
| 50-103 km/h jetzt | 1 % | 0 % | 4 % | 6 % | 3 % |

Übrig bleibt je Klasse ein 2-4 km/h schmales Band zwischen 66 und 74 km/h, in dem die Stoßstange genau die Oberkante trifft. Die Sterne von 90 bis 170 km/h sind gleich. Nur an der 31-m-Grenze zählen einzelne Fahrten jetzt, die vorher umkippten.

**`solid` an Flächen.** Eine Fläche mit `solid: true` ist ein Block auf dem Gelände: Ihre Seiten halten Autos auf, ihre Oberseite trägt sie (`areaBlock` in `mapData.ts`). Das Gelände darunter bleibt, wie es ist. Nötig sind `walls`, eine feste Höhe `y` und ein Rechteck.

**Nach Änderungen an der Physik** neu laufen lassen: `tests/shared/sim/limits.test.ts`, `scripts/race-sim.ts` und `scripts/activities-calibrate.ts`.

### 5.9 Anzeige, Touch-Knöpfe, Einstieg

**Ordnung.** Die Bildmitte mit der Straße bis zum Fluchtpunkt bleibt frei. Jeder Platz zeigt höchstens ein Ding.

| Platz | Inhalt |
| --- | --- |
| oben links | Radar |
| daneben | was gerade läuft: Versuch, sonst Kombo; in Party und Rennen die Pille mit Punkten oder Platz |
| unter dem Radar | was kommt und geht: Ergebnis, sonst Entdeckung, sonst Wegweiser; in der Party die Powerups |
| oben rechts | Raum und Rang, auf dem Handy dazu das Instrument |
| unten rechts | Tacho, auf dem Handy DRIFT |

Hochkant rutscht die Pille in die zweite Reihe neben dem Radar. Die Maße stehen als CSS-Variablen am Anfang von `src/client/style.css` („WHERE THE HUD SITS“). Eine Bildschirmgröße ändert nur diese Maße, die Elemente lesen sie. Wer ein neues Feld braucht, nimmt einen der Plätze und regelt mit `:has()`, was dort weicht.

**Ausblenden.** Nach 2,5 s über 25 km/h treten Raum-Chip, Reset, Kamera und AUTO zurück, nach 1 s unter 6 km/h sind sie wieder da (`src/client/ui/hudFocus.ts`, Klasse `hud-rolling` am `body`). Sie bleiben dabei bedienbar.

**Daumen.** DRIFT sitzt unten rechts in der Ecke, seine Trefferfläche reicht bis an den Rand. BOOST liegt direkt links daneben, SHOOT oder BRAKE über DRIFT. Hupe, Kamera, Reset und AUTO liegen außerhalb des Bogens. Jedes Ziel hat mindestens 48 px, Reset mindestens 60 px Abstand zu DRIFT. Notch und Home-Leiste gehen über `env(safe-area-inset-*)` ein. Solange Raum-Menü oder Rangliste offen ist, sind die Knöpfe rechts ausgeblendet.

**Menü quer.** Modus und DRIVE sind ohne Scrollen zu sehen, geprüft bis hinunter zu 290 px Höhe ([`docs/ui.md`](ui.md) 4.2).

**Einstieg.** Neue Spieler starten in Free Roam (`FIRST_MODE` in `ui/menu/menuState.ts`), eine gespeicherte Wahl bleibt. Die Vorgabe des Servers für Clients ohne Angabe ist weiter Party.

**Erstes Bild.** Das Menü zeigt das Auto je Karte an einem Stellplatz mit Landschaft dahinter (`showroomSpot` in `src/shared/map/registry.ts`). Ladebild und Kartenkacheln sind Aufnahmen aus dem Spiel. DRIVE nimmt auf jeder Karte den Kran über den Himmel. Einzelheiten in [`docs/ui.md`](ui.md) 3.3, 4.1 und 6.

- **Nach einer Kartenänderung:** `tests/client/showroomSpots.test.ts` meldet, wenn etwas im Weg steht. Dann `showroomSpot` versetzen.
- **Nach einer Änderung an Licht, Autos oder Karten:** `npm run build`, dann `npx tsx tools/ui/keyart.ts` und `npx tsx tools/ui/map-cards.ts`.

**Lesbarkeit.** Kleinster Kontrast der Texte gegen das, was wirklich dahinter liegt (acht Blickrichtungen in der Stadt, Handy quer und Desktop): 4,9 um 15 Uhr, 5,4 um 18 Uhr, 7,2 um 22 Uhr. Zurückgetretene Chips sind davon ausgenommen.

**Prüfung.** `tests/e2e-render/touch-hud.spec.ts` misst in acht Handy- und Tabletgrößen Überlappungen, freie Straße, Zielgrößen und die Lage der Knöpfe, auch mit langen Namen und in Rennen und Party. `tests/e2e/mobile.spec.ts` prüft das Menü quer und Lenken, DRIFT und BOOST mit drei Fingern. `tests/client/hudFocus.test.ts` prüft das Zurücktreten.

**Grenzen.**

- Countdown und „GO“ im Rennen liegen kurz über der Straße. Das Auto steht dabei in der Startaufstellung.
- Party zeigt mehr als zwei Felder: Punkte, Rang, Raum und bis zu drei Powerups. Alle liegen am Rand.
- Das Tuning-Feld (`?tune=1`) ist nicht einsortiert und verdeckt auf dem Handy quer den Knopf SHOOT.
- Geprüft ist im Chromium mit nachgebildeten Fingern, nicht auf einem echten Gerät.

### 5.10 Zerbrechliches am Straßenrand

**Was bricht.** Alles Kleine ohne Collider: Pfosten und Latten der Weidezäune, Briefkästen, Palettenstapel, Sonnenschirme, Volleyballnetze. Büsche rascheln, verlieren Blätter und liegen unter dem eigenen Auto flach. Es ist nur Optik: Jeder Client rechnet es aus den Autos aus, die er zeichnet (eigenes Auto, Mitspieler, Bots, Verkehr). Sim, Protokoll und Fahrverhalten wissen nichts davon, und auf zwei Bildschirmen fliegt es verschieden.

| Datei | Aufgabe |
| --- | --- |
| `src/client/world/breakables.ts` | Suche über ein 8-m-Raster, Bruch, Flug, Liegen, Rückkehr |
| `src/client/world/chunkedInstances.ts`, `mergedParts.ts` | dieselben Meshes zeichnen Stehendes und lose Teile (`PartHost`) |
| `src/client/world/mapWorld.ts` | meldet die Dinge an (`breakables.add`) |
| `src/client/effects/breakage.ts` | Autos einsammeln, Geräusch, Splitter, kleiner Kamerastoß beim eigenen Auto |
| `src/client/world/bushes.ts` | drückt gepflanzte Büsche unter dem eigenen Auto nieder |

**Ablauf**

- Bis 3 m/s kippt alles zur Seite, darüber bricht es. Was im Boden steckt, knickt bis 7 m/s am Fuß um und wird erst darüber ausgerissen.
- Teile liegen 9 s und versinken dann. Es gibt höchstens 96 (Desktop), 56 (Handy) oder 32 (Software) zugleich, das älteste macht Platz.
- Nach 60 s steht das Ding wieder, sobald es außerhalb des Blickfelds oder über 180 m entfernt ist und kein Auto dort steht. Eine Latte wartet auf ihre beiden Pfosten.

**Kosten.** Kein Draw Call mehr, weder im Ruhezustand noch im Flug (gemessen am Weidezaun: Desktop 137 und 137, Handy-Stufe 75 und 75). `Breakables.update` braucht auf einem M5 Pro im Mittel 0,01 bis 0,03 ms in Ruhe und 0,05 bis 0,07 ms mit 50 bis 62 Teilen. Auf einem echten Handy ist nichts gemessen.

**Hinweise für die Integration**

- **Neues Ding anmelden:** Mesh über `ChunkedInstances` mit `spare` oder über `MergedParts` bauen, dann `breakables.add` vor `seal()` aufrufen. Es darf keinen Collider haben, sonst prallt das Auto ab, bevor etwas bricht.
- **Werbetafeln und große Einzelstücke** haben Collider in den Kartendaten (5.11), sie brechen nicht.
- **Leitpfosten der Rennstrecken** (`delineators`) hätten ebenfalls keinen Collider. Zurzeit nutzt sie keine Strecke.

### 5.11 Alpendorf, weiße Linien, Kollision der Schilder

**Alpen Pass (mapVersion 2).** An Wohnstraßen stehen Chalets und Höfe statt spanischer Häuser: sieben Modelle, dazu eine Kirche mit Zwiebelturm bei (-160, 365) als Landmarke. Liegt die Straße 35 m oder höher (`SNOW_ROOFS_FROM`), haben die Dächer Schnee. Auf der Karte stehen 139 Häuser, zwei davon neu am Pass. US-Briefkästen und kalifornischer Mohn fehlen in den Alpen.

| Größte Werte | vorher | jetzt | Grenze |
| --- | --- | --- | --- |
| Desktop, 18 Blicke | 139 Draw Calls, 642k Dreiecke | 139, 654k | 300, 1,2 Mio. |
| Handy, 18 Blicke | 104, 234k | 104, 246k | 150, 500k |

**Modellgruppen je Karte.** Eine Karte lädt nur die Gruppen, die sie zeichnet (`kitPiecesOf` in `src/client/world/kitPieces.ts`). Das Größenlimit von 2,4 MB gilt deshalb je Karte statt für alle Gruppen zusammen: Bulli Bay 2,38 MB, Logge Forge 1,15 MB, Alpen Pass 0,86 MB, Stunt Forge 0,50 MB. Bulli Bay hat damit kaum noch Luft. Beim Wechsel der Karte lädt nur nach, was fehlt.

**Straßen.** `center: 'solidWhite'` zeichnet eine durchgezogene weiße Mittellinie (Pass, Gletscherstraße). Mit `bends: 'solid'` wird eine gestrichelte Linie in Kurven unter 250 m Radius durchgezogen (Talstraßen). Die gelben Reflektoren sitzen nur noch auf gelben Linien.

**Kollision.** Werbetafeln, der 9:16-Rahmen und der rote Knopf haben Collider. Bei Tafeln sind es nur die Pfosten, unter der Tafel passt ein Auto durch. Auch Bögen, Schilderbrücke, Portal, Leuchtsäulen und Symbole sind nachgemessen. `tests/tools/models/heroPropColliders.test.ts` vergleicht jedes Modell in Stoßstangenhöhe mit seinen Collidern, Abweichung unter 0,5 m. `validate.ts` meldet Pfosten, die in die Fahrbahn ragen. Das Nether-Portal auf Logge Forge stand schräg mit beiden Pfosten auf der Straße, es ist jetzt gedreht und 1,35-mal so groß.

**Versionen.** Alpen Pass 2, Stunt Forge 2, Logge Forge 3. Bulli Bay bleibt bei 5, weil diese Version noch nicht veröffentlicht ist.

### 5.12 Downtown: Seiten- und Rückwände

Die Häuser des Bausatzes haben nur eine Schauseite. An Lücken, Ecken und über niedrigeren Nachbarn standen glatte, leere Wände, die erste gleich neben dem Startplatz von Bulli Bay. Jetzt bekommt jede Wand, die man sehen kann, ein eigenes Gesicht. Das kostet keinen Draw Call und kein Byte in den Hausmodellen.

- **Plan** (`src/client/world/wallPlan.ts`): Je Haus wird gerechnet, welche Wand über den Nachbarn hinausragt. Daraus folgen Material, Reklame und Anbauten. Der Zufall hängt an Straße, Seite und Hausnummer, also sieht jeder Spieler dieselbe Stadt.
- **Anbauten** (`wallParts.ts`): Fensterbänke, Fenster, Klimageräte, Regenrohre, Lüftungskanäle, Zähler, Türen und Feuertreppen. Sie entstehen im Client und werden mit den Häusern der Zelle verschmolzen. Unter 2,5 m Höhe ragt nichts weiter als 30 cm vor, denn die Anbauten haben keine Collider.
- **Wandfläche** (`src/client/render/kitWalls.ts`): Der Shader zeichnet blätternden Putz, gestrichenen oder blanken Ziegel, Sockel, Schmutz, zugemauerte Fenster und verblasste Reklame. Welche Wand er vor sich hat, steht in ganzen Umläufen der Texturkoordinaten (ab 64, darunter liegen die Nummern der Fenster).
- **Reklame** (`tools/textures/wall_signs.py`): sechs erfundene Marken in einem Blatt mit 33 KB.
- **Eckhäuser auf dem Handy:** Die gröberen Modelle hatten seitlich keine Fenster. Beim Laden übernehmen sie jetzt die der feinsten Stufe.

| Größte Werte in Downtown, 12 Blicke | vorher | jetzt | Grenze |
| --- | --- | --- | --- |
| Desktop | 143 Draw Calls, 867k Dreiecke | 146, 937k | 300, 1,2 Mio. |
| Handy | 101, 348k | 101, 361k | 150, 500k |

### 5.13 Logge Forge: der Osten

Der Südosten war eine einzige Industriefläche: flacher, nackter Boden mit 26 Pflanzen. Daraus sind vier zusammenhängende Gebiete geworden. Straßen, Rennstrecken, Aktivitäten, Sammelstücke, Rampen und alle 139 Häuser stehen, wo sie waren, und die Fahrbahnen liegen auf den Millimeter gleich hoch. Alles Neue ist offenes Gelände ohne Einträge in `roads.json`: Kies auf der Karte ist frei von Bäumen und damit eine Piste.

| Ort | Lage | Was man dort fährt |
| --- | --- | --- |
| Köhlerwald | (640, 120) bis (432, 126) | Kiesrunde von rund 650 m über die Halde, durch den MelodAI-Bogen, zwei Kuppen. Einfahrten von der GeoGames Avenue bei x = 462 und x = 585, Verbindung nach Süden bei (495, 276) |
| Schlackenhalde | Kante (512, 107), Richtung Osten | 14 m hohe Halde mit Anlauf von Westen und fallender Landung. Flugweite 13, 25, 40 und 55 m bei 60, 80, 100 und 120 km/h |
| Alte Erzgrube | Mitte (452, 578) | 12 m tiefer Tagebau mit Terrassen, Kran und Wasserturm. Förderstraße ab (371, 345) mit zwei Kuppen, vorbei am Schild bei (380, 480) |
| Codex-Abfahrt | (618, 542) bis (476, 572) | vom Aussichtspunkt 54 m hinunter in die Grube, auch bergauf fahrbar |
| Dünenbucht und Ostkap | (806, 12) bis (856, 325) | drei Querdünen am Strand, dann hinauf zum Leuchtturm über der Steilküste. Zurück zum Ring geht es an beiden Enden |

Der Sudsblaster-Steinbruch ist kein graues Rechteck mehr, sondern hat eine Abbauwand im Norden und Osten.

**Probe.** `tests/shared/map/forgeEast.test.ts` fährt fünf Linien und den Sprung mit allen Fahrzeugklassen und der echten Physik: ankommen, auf den Rädern bleiben, nichts treffen. Größte Werte in 22 Blicken: Desktop 167 Draw Calls und 629k Dreiecke, Handy 102 und 229k.

**Für spätere Änderungen.** Geländeformen dürfen die Mittellinie einer Straße nicht berühren, sonst ändert sich deren Höhenprofil und damit Rennzeiten und Sprungweiten. Auf Kies und Erde darf eine 2-m-Zelle höchstens 3 cm verwunden sein (`validate.ts`), deshalb liegen die Kuppen parallel zum Raster und die Terrassen auf Fels.
