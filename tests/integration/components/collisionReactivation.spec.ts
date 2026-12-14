import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
    await page.addScriptTag({ path: "dist/kaplay.js" });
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

                // Transforms are propagated to children once per drawn frame.
                const moved = new Promise<void>(resolve => {
                    boss.onCollide(other => {
                        if (other !== trigger) return;
                        child.pos = k.vec2(120, 100);
                        parent.pos = k.vec2(200, 100);
                        resolve();
                    });
                });
                await moved;
                await k.wait(0.1);

                return {
                    boss: child.isColliding(boss),
                    player: child.isColliding(player),
                    x: child.worldBbox().pos.x,
                };
            }, broadPhase);

            expect(result).toEqual({ boss: false, player: true, x: 320 });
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
