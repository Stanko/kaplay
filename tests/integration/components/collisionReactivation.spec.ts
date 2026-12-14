import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
    await page.addScriptTag({ path: "dist/kaplay.js" });
});

test("nested sensor bounds follow ancestor changes without a draw", async ({ page }) => {
    const positions = await page.evaluate(() => {
        const k = kaplay({ global: false });
        k.setVolume(0);

        const root = k.add([k.pos(10, 0), k.scale(1), k.skew(0, 0)]);
        const parent = root.add([k.pos(5, 10)]);
        const sensor = parent.add([
            k.pos(5, 0),
            k.rect(10, 10),
            k.area({ isSensor: true }),
        ]);
        const x = () => sensor.worldBbox().pos.x;
        const initial = x();
        root.scale = k.vec2(2);
        const scaled = x();
        root.skew.x = 45;
        const skewed = x();
        parent.parent = null;
        return [initial, scaled, skewed, x()];
    });

    expect(positions).toEqual([20, 30, 50, 10]);
});

test("a destroyed nested sensor keeps its last world position", async ({ page }) => {
    const positions = await page.evaluate(() => {
        const k = kaplay({ global: false });
        k.setVolume(0);

        const addNested = () => {
            const parent = k.add([k.pos(200, 50)]);
            const sensor = parent.add([
                k.pos(0, 0),
                k.rect(12, 12),
                k.area({ isSensor: true }),
            ]);
            // Move both, so the area isn't up to date when destroyed
            sensor.pos = k.vec2(10, 10);
            parent.pos = k.vec2(300, 50);
            return { parent, sensor };
        };

        const positions: number[] = [];
        for (const destroyed of ["sensor", "parent"] as const) {
            const objs = addNested();
            objs.sensor.onDestroy(() => {
                positions.push(objs.sensor.worldBbox().pos.x);
            });
            objs[destroyed].destroy();
            positions.push(objs.sensor.worldBbox().pos.x);
        }
        return positions;
    });

    expect(positions).toEqual([310, 310, 310, 310]);
});

test("destroying a child preserves bounds through unpause, show and collision end", async ({ page }) => {
    const positions = await page.evaluate(() => {
        const k = kaplay({ global: false });
        k.setVolume(0);

        const parent = k.add([k.pos(200, 50)]);
        const child = parent.add([
            k.pos(10, 0),
            k.rect(12, 12),
            k.area({ isSensor: true }),
        ]);
        const other = k.add([
            k.pos(212, 52),
            k.rect(12, 12),
            k.area({ isSensor: true }),
        ]);
        const positions: number[] = [];
        child.onUnpause(() => positions.push(child.worldBbox().pos.x));
        child.onShow(() => positions.push(child.worldBbox().pos.x));
        child.onDestroy(() => positions.push(child.worldBbox().pos.x));
        other.onCollideEnd(target => positions.push(target.worldBbox().pos.x));

        k._k.game.systems.find(s => s.name === "collision")!.run();
        other.fixedUpdate();
        parent.paused = true;
        parent.hidden = true;
        parent.pos.x += 20;
        child.destroy();
        other.fixedUpdate();
        return positions;
    });

    expect(positions).toEqual([230, 230, 230, 230]);
});

test("grid skips a destroyed target before reading its shape", async ({ page }) => {
    const destroyed = await page.evaluate(() => {
        const k = kaplay({
            global: false,
            width: 480,
            height: 270,
            broadPhaseCollisionAlgorithm: "grid",
        });
        k.setVolume(0);

        const sensor = (x: number) =>
            k.add([
                k.pos(x, 100),
                k.rect(12, 12),
                k.area({ isSensor: true }),
            ]);
        const source = sensor(100);
        const trigger = sensor(102);
        const target = sensor(104);
        target.onDestroy(() => target.unuse("rect"));
        source.onCollideUpdate(other => {
            if (other !== trigger) return;
            target.pos.x++;
            target.destroy();
        });

        k._k.game.systems.find(s => s.name === "collision")!.run();
        return !target.exists();
    });

    expect(destroyed).toBe(true);
});

// Sensors are placed diagonally, so both sweep and prune axes
// visit the pairs in the order they were added.
for (const broadPhase of ["sap", "sapv", "quadtree", "grid"] as const) {
    test.describe(`${broadPhase} broad phase`, () => {
        for (const move of ["active", "recycled", "reactivated"] as const) {
            test(`${move} sensor moved mid-pass collides at its new position`, async ({ page }) => {
                const hits = await page.evaluate(([broadPhase, move]) => {
                    const k = kaplay({
                        global: false,
                        width: 480,
                        height: 270,
                        broadPhaseCollisionAlgorithm: broadPhase,
                        narrowPhaseCollisionAlgorithm: "box",
                    });
                    k.volume(0);

                    const runCollision = k._k.game.systems.find(s =>
                        s.name === "collision"
                    )!.run;
                    const addSensor = (x: number, y: number) =>
                        k.add([
                            k.pos(x, y),
                            k.rect(12, 12),
                            k.area({ isSensor: true }),
                        ]);
                    const boss = addSensor(100, 100);
                    const trigger = addSensor(102, 102);
                    const bullet = addSensor(104, 104);
                    const player = addSensor(320, 200);
                    bullet.paused = move === "reactivated";

                    let moved = false;
                    boss.onCollide(other => {
                        if (other !== trigger) return;
                        if (move === "recycled") bullet.paused = true;
                        bullet.pos = player.pos.clone();
                        bullet.paused = false;
                        moved = true;
                    });

                    const hits: string[] = [];
                    bullet.onCollideUpdate(other => {
                        if (!moved) return;
                        if (other === boss) hits.push("boss");
                        if (other === trigger) hits.push("trigger");
                        if (other === player) hits.push("player");
                    });

                    runCollision();
                    const firstPass = hits.splice(0);
                    runCollision();
                    return { moved, firstPass, secondPass: hits };
                }, [broadPhase, move] as const);

                expect(hits.moved).toBe(true);
                // Whether the new position is already checked in the same pass
                // depends on the broad phase.
                expect(hits.firstPass).not.toContain("boss");
                expect(hits.firstPass).not.toContain("trigger");
                expect(hits.secondPass).toEqual(["player"]);
            });
        }

        test("a reused parent's sensor follows it before the next draw", async ({ page }) => {
            const hits = await page.evaluate(broadPhase => {
                const k = kaplay({
                    global: false,
                    width: 480,
                    height: 270,
                    broadPhaseCollisionAlgorithm: broadPhase,
                    narrowPhaseCollisionAlgorithm: "box",
                });
                k.setVolume(0);

                const runCollision = k._k.game.systems.find(s =>
                    s.name === "collision"
                )!.run;
                const target = (x: number) =>
                    k.add([
                        k.pos(x, 100),
                        k.rect(12, 12),
                        k.area({ isSensor: true }),
                    ]);
                const oldTarget = target(80);
                const newTarget = target(320);
                const missile = k.add([k.pos(80, 100)]);
                const sensor = missile.add([
                    k.rect(12, 12),
                    k.area({ isSensor: true }),
                ]);

                runCollision();
                missile.paused = true;
                missile.moveTo(320, 100);
                missile.paused = false;

                const hits: string[] = [];
                sensor.onCollideUpdate(other => {
                    if (other === oldTarget) hits.push("old");
                    if (other === newTarget) hits.push("new");
                });
                runCollision();
                return hits;
            }, broadPhase);

            expect(hits).toEqual(["new"]);
        });

        test("a child moved together with its parent mid-pass collides at its new position", async ({ page }) => {
            const result = await page.evaluate(async (broadPhase) => {
                const k = kaplay({
                    global: false,
                    width: 480,
                    height: 270,
                    broadPhaseCollisionAlgorithm: broadPhase,
                    narrowPhaseCollisionAlgorithm: "box",
                });
                k.volume(0);

                const addSensor = (
                    x: number,
                    y: number,
                    parent = k._k.game.root,
                ) => parent.add([
                    k.pos(x, y),
                    k.rect(12, 12),
                    k.area({ isSensor: true }),
                ]);
                const boss = addSensor(100, 100);
                const trigger = addSensor(102, 102);
                const parent = k.add([k.pos(0, 0)]);
                const child = addSensor(104, 104, parent);
                const player = addSensor(320, 200);

                let staleHit = false;
                child.onCollideUpdate(other => {
                    if (other === boss || other === trigger) staleHit = true;
                });
                const moved = new Promise<void>(resolve => {
                    boss.onCollide(other => {
                        if (other !== trigger) return;
                        child.pos = k.vec2(105, 105);
                        parent.pos = k.vec2(215, 95);
                        resolve();
                    });
                });
                await moved;
                await k.wait(0.1);

                return {
                    staleHit,
                    boss: child.isColliding(boss),
                    player: child.isColliding(player),
                    x: child.worldBbox().pos.x,
                };
            }, broadPhase);

            expect(result).toEqual({
                staleHit: false,
                boss: false,
                player: true,
                x: 320,
            });
        });

        for (const endpoint of ["source", "target"] as const) {
            test(`a queued pair is skipped when its ${endpoint} is paused`, async ({ page }) => {
                const result = await page.evaluate(([broadPhase, endpoint]) => {
                    const k = kaplay({
                        global: false,
                        width: 480,
                        height: 270,
                        broadPhaseCollisionAlgorithm: broadPhase,
                        narrowPhaseCollisionAlgorithm: "box",
                    });
                    k.volume(0);

                    const runCollision = k._k.game.systems.find(s =>
                        s.name === "collision"
                    )!.run;
                    const addSensor = (offset: number) =>
                        k.add([
                            k.pos(100 + offset, 100 + offset),
                            k.rect(12, 12),
                            k.area({ isSensor: true }),
                        ]);
                    const source = addSensor(0);
                    const trigger = addSensor(2);
                    const target = addSensor(4);
                    const deactivated = endpoint === "source" ? source : target;
                    let collided = false;

                    source.onCollideUpdate(other => {
                        if (other === trigger) deactivated.paused = true;
                        if (other === target) collided = true;
                    });

                    runCollision();
                    return { paused: deactivated.paused, collided };
                }, [broadPhase, endpoint] as const);

                expect(result).toEqual({ paused: true, collided: false });
            });
        }

        for (const change of ["area", "body", "isSensor"] as const) {
            for (const endpoint of ["source", "target"] as const) {
                test(`a queued pair is skipped when its ${endpoint} loses ${change}`, async ({ page }) => {
                    const result = await page.evaluate(
                        ([broadPhase, change, endpoint]) => {
                            const k = kaplay({
                                global: false,
                                width: 480,
                                height: 270,
                                broadPhaseCollisionAlgorithm: broadPhase,
                                narrowPhaseCollisionAlgorithm: "box",
                            });
                            k.setVolume(0);

                            const runCollision = k._k.game.systems.find(s =>
                                s.name === "collision"
                            )!.run;
                            const isSensor = change === "isSensor";
                            const addObj = (offset: number) => {
                                const obj = k.add([
                                    k.pos(100 + offset, 100 + offset),
                                    k.rect(12, 12),
                                    k.area({ isSensor }),
                                ]);
                                if (!isSensor) {
                                    obj.use(k.body({ isStatic: true }));
                                }
                                return obj;
                            };
                            const source = addObj(0);
                            const trigger = addObj(2);
                            const target = addObj(4);
                            const changed = endpoint === "source"
                                ? source
                                : target;
                            let didChange = false;
                            let collided = false;

                            source.onCollideUpdate(other => {
                                if (other !== trigger) {
                                    return;
                                }
                                didChange = true;
                                if (isSensor) {
                                    changed.isSensor = false;
                                }
                                else changed.unuse(change);
                            });
                            const onHit = (a: unknown, b: unknown) => {
                                if (didChange && a === b) {
                                    collided = true;
                                }
                            };
                            source.onCollideUpdate(o =>
                                onHit(o, target)
                            );
                            target.onCollideUpdate(o => onHit(o, source));

                            runCollision();
                            return { didChange, collided };
                        },
                        [broadPhase, change, endpoint] as const,
                    );

                    expect(result).toEqual({
                        didChange: true,
                        collided: false,
                    });
                });
            }
        }

        test("toggling pause in place does not end an ongoing collision", async ({ page }) => {
            const events = await page.evaluate((broadPhase) => {
                const k = kaplay({
                    global: false,
                    width: 480,
                    height: 270,
                    broadPhaseCollisionAlgorithm: broadPhase,
                    narrowPhaseCollisionAlgorithm: "box",
                });
                k.volume(0);

                const runCollision = k._k.game.systems.find(s =>
                    s.name === "collision"
                )!.run;
                const addSensor = (offset: number) =>
                    k.add([
                        k.pos(100 + offset, 100 + offset),
                        k.rect(12, 12),
                        k.area({ isSensor: true }),
                    ]);
                const source = addSensor(0);
                const trigger = addSensor(2);
                const target = addSensor(4);
                let pass = 0;
                const events: string[] = [];

                source.onCollideUpdate(other => {
                    if (pass !== 2 || other !== trigger) return;
                    target.paused = true;
                    target.paused = false;
                    events.push("toggle");
                });
                target.onCollide(other => {
                    if (other === source) events.push("collide");
                });
                target.onCollideEnd(other => {
                    if (other === source) events.push("collideEnd");
                });

                for (pass = 1; pass <= 3; pass++) {
                    k._k.game.root.fixedUpdate();
                    runCollision();
                }
                return events;
            }, broadPhase);

            expect(events).toEqual(["collide", "toggle"]);
        });
    });
}
