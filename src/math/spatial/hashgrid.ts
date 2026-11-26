import { DEF_HASH_GRID_SIZE } from "../../constants/general";
import {
    type AreaComp,
    getLocalAreaVersion,
    getRenderAreaVersion,
} from "../../ecs/components/physics/area";
import {
    getTransformVersion,
    objectTransformNeedsUpdate,
} from "../../ecs/entity/GameObjRaw";
import { exists, isPaused } from "../../ecs/entity/utils";
import type { GameObj } from "../../types";
import type { Rect } from "../math";
import { calcTransform } from "../various";

export type HashGridOpt = {
    hashGridSize?: number;
};

type AreaObject = GameObj<AreaComp>;

export class HashGrid {
    bounds: Rect;
    cellSize: number;
    columns = 0;
    grid: Array<Array<GameObj<AreaComp>>> = [];
    hashesForObject: Map<GameObj<AreaComp>, Array<number>> = new Map<
        GameObj<AreaComp>,
        Array<number>
    >();
    versionsForObject: Map<
        AreaObject,
        [
            transformVersion: number,
            renderAreaVersion: number,
            localAreaVersion: number,
        ]
    > = new Map();
    private readonly cellIndexScratch: number[] = [];

    constructor(bounds: Rect, opt: HashGridOpt) {
        this.bounds = bounds.clone();
        this.cellSize = opt.hashGridSize || DEF_HASH_GRID_SIZE;
        this.setBounds(
            bounds.pos.x,
            bounds.pos.y,
            bounds.pos.x + bounds.width,
            bounds.pos.y + bounds.height,
        );
    }

    add(obj: GameObj<AreaComp>) {
        const bbox = obj.worldBbox();
        if (!this._isInside(bbox)) {
            this._resizeToFit(bbox);
        }
        // Add the object to all cells covered by its bbox
        const hashes: number[] = [];
        this.writeCellIndices(bbox, hashes);
        for (const hash of hashes) {
            this._addObjectToGridByHash(obj, hash);
        }
        this.hashesForObject.set(obj, hashes);
        this.versionsForObject.set(obj, [
            getTransformVersion(obj),
            getRenderAreaVersion(obj),
            getLocalAreaVersion(obj),
        ]);
    }

    remove(obj: GameObj<AreaComp>) {
        // Remove the object from all cells it is contained in
        const hashes = this.hashesForObject.get(obj);
        if (hashes) {
            for (const hash of hashes) {
                this._removeObjectFromGridByHash(obj, hash);
            }
        }
        this.hashesForObject.delete(obj);
        this.versionsForObject.delete(obj);
    }

    clear() {
        this.grid = [];
        this.hashesForObject.clear();
        this.versionsForObject.clear();
    }

    update() {
        const newHashes = this.cellIndexScratch;
        for (const [obj, oldHashes] of this.hashesForObject) {
            // Check if this world area changed since last frame
            const versions = this.versionsForObject.get(obj)!;
            const [previousTransform, previousRenderArea, previousLocalArea] =
                versions;
            const transformVersion = getTransformVersion(obj);
            const renderAreaVersion = getRenderAreaVersion(obj);
            const localAreaVersion = getLocalAreaVersion(obj);
            if (
                previousTransform === transformVersion
                && previousRenderArea === renderAreaVersion
                && previousLocalArea === localAreaVersion
            ) {
                // No change
                continue;
            }

            if (objectTransformNeedsUpdate(obj)) {
                calcTransform(obj, obj.transform);
            }
            else {
                versions[0] = transformVersion;
            }
            versions[1] = renderAreaVersion;
            versions[2] = localAreaVersion;

            this.writeCellIndices(obj.worldBbox(), newHashes);
            if (!sameCellIndices(oldHashes, newHashes)) {
                this.updateCellMembership(obj, oldHashes, newHashes);
            }
        }
    }

    /** Visits each potential collision pair once. */
    iterPairs(
        pairCb: (obj1: GameObj<AreaComp>, obj2: GameObj<AreaComp>) => void,
    ) {
        const gridAtStart = this.grid;
        const processedObjects = new Set<AreaObject>();

        // Earlier collision callbacks can change which objects are eligible.
        for (const [obj1, hashes] of this.hashesForObject) {
            // Rebuilding replaces the cells and can reinsert visited objects.
            if (this.grid !== gridAtStart && processedObjects.has(obj1)) {
                continue;
            }
            if (!isValidCollisionObject(obj1)) continue;
            processedObjects.add(obj1);

            const collisions = new Set<GameObj<AreaComp>>();
            for (let i = 0; i < hashes.length; i++) {
                const hash = hashes[i];
                const cell = this.grid[hash];
                for (let j = 0; j < cell.length; j++) {
                    const obj2 = cell[j];
                    if (
                        !processedObjects.has(obj2)
                        && isValidCollisionObject(obj2)
                    ) {
                        collisions.add(obj2);
                    }
                }
            }
            for (const obj2 of collisions) {
                pairCb(obj1, obj2);
            }
        }
    }

    /** Visits objects in the cells covered by the rectangle. */
    retrieve(rect: Rect, retrieveCb: (obj: GameObj<AreaComp>) => void) {
        // Get the hashes of the covered cells
        const hashes = this.cellIndexScratch;
        this.writeCellIndices(rect, hashes);
        // Collect the objects inside the cells
        const hits = new Set<GameObj<AreaComp>>();
        for (let i = 0; i < hashes.length; i++) {
            const hash = hashes[i];
            const cell = this.grid[hash];
            if (cell) {
                for (let j = 0; j < cell.length; j++) {
                    hits.add(cell[j]);
                }
            }
        }
        hits.forEach(retrieveCb);
    }

    private writeCellIndices(rect: Rect, cellIndices: number[]) {
        const cellSize = this.cellSize;
        const left = rect.pos.x - this.bounds.pos.x;
        const top = rect.pos.y - this.bounds.pos.y;
        const right = left + rect.width;
        const bottom = top + rect.height;
        if (
            right < -cellSize || left > this.bounds.width + cellSize
            || bottom < -cellSize || top > this.bounds.height + cellSize
            || left > right || top > bottom
        ) {
            cellIndices.length = 0;
            return;
        }

        // Fold the one-cell buffer into the edge cells. Include both ends
        // so touching rectangles share a cell.
        const maxColumn = this.columns - 1;
        const maxRow = Math.round(this.bounds.height / cellSize) - 1;
        const firstColumn = Math.min(
            maxColumn,
            Math.floor(Math.max(0, left) / cellSize),
        );
        const lastColumn = Math.min(
            maxColumn,
            Math.floor(Math.max(0, right) / cellSize),
        );
        const firstRow = Math.min(
            maxRow,
            Math.floor(Math.max(0, top) / cellSize),
        );
        const lastRow = Math.min(
            maxRow,
            Math.floor(Math.max(0, bottom) / cellSize),
        );

        // Row-major order gives the membership update a sorted, unique list.
        let count = 0;
        for (let row = firstRow; row <= lastRow; row++) {
            const rowStart = row * this.columns;
            for (let column = firstColumn; column <= lastColumn; column++) {
                cellIndices[count++] = rowStart + column;
            }
        }
        cellIndices.length = count;
    }

    private updateCellMembership(
        obj: AreaObject,
        previousCells: number[],
        nextCells: number[],
    ) {
        let previousIndex = 0;
        let nextIndex = 0;
        while (
            previousIndex < previousCells.length && nextIndex < nextCells.length
        ) {
            const previousCell = previousCells[previousIndex];
            const nextCell = nextCells[nextIndex];
            if (previousCell === nextCell) {
                previousIndex++;
                nextIndex++;
            }
            else if (previousCell < nextCell) {
                this._removeObjectFromGridByHash(obj, previousCell);
                previousIndex++;
            }
            else {
                this._addObjectToGridByHash(obj, nextCell);
                nextIndex++;
            }
        }
        for (; previousIndex < previousCells.length; previousIndex++) {
            this._removeObjectFromGridByHash(obj, previousCells[previousIndex]);
        }
        for (; nextIndex < nextCells.length; nextIndex++) {
            this._addObjectToGridByHash(obj, nextCells[nextIndex]);
        }

        previousCells.length = nextCells.length;
        for (let i = 0; i < nextCells.length; i++) {
            previousCells[i] = nextCells[i];
        }
    }

    private _addObjectToGridByHash(obj: GameObj<AreaComp>, hash: number) {
        (this.grid[hash] ??= []).push(obj);
    }

    private _removeObjectFromGridByHash(obj: GameObj<AreaComp>, hash: number) {
        const objects = this.grid[hash];
        const index = objects.indexOf(obj);
        if (index >= 0) {
            objects.splice(index, 1);
        }
    }

    private _isInside(bbox: Rect) {
        return bbox.pos.x >= this.bounds.pos.x
            && bbox.pos.y >= this.bounds.pos.y
            && bbox.pos.x + bbox.width <= this.bounds.pos.x + this.bounds.width
            && bbox.pos.y + bbox.height
                <= this.bounds.pos.y + this.bounds.height;
    }

    private _resizeToFit(bbox: Rect) {
        // Rectangle union
        this.setBounds(
            Math.min(this.bounds.pos.x, bbox.pos.x),
            Math.min(this.bounds.pos.y, bbox.pos.y),
            Math.max(
                this.bounds.pos.x + this.bounds.width,
                bbox.pos.x + bbox.width,
            ),
            Math.max(
                this.bounds.pos.y + this.bounds.height,
                bbox.pos.y + bbox.height,
            ),
        );

        const objects = [...this.hashesForObject.keys()];
        this.clear();

        for (const obj of objects) {
            this.add(obj);
        }
    }

    private setBounds(
        left: number,
        top: number,
        right: number,
        bottom: number,
    ) {
        const firstColumn = Math.floor(left / this.cellSize);
        const firstRow = Math.floor(top / this.cellSize);
        this.columns = Math.max(
            1,
            Math.ceil(right / this.cellSize) - firstColumn,
        );
        const rows = Math.max(1, Math.ceil(bottom / this.cellSize) - firstRow);
        this.bounds.pos.x = firstColumn * this.cellSize;
        this.bounds.pos.y = firstRow * this.cellSize;
        this.bounds.width = this.columns * this.cellSize;
        this.bounds.height = rows * this.cellSize;
    }
}

function sameCellIndices(previousCells: number[], nextCells: number[]) {
    if (previousCells.length !== nextCells.length) return false;
    for (let i = 0; i < previousCells.length; i++) {
        if (previousCells[i] !== nextCells[i]) return false;
    }
    return true;
}

function isValidCollisionObject(obj: GameObj) {
    return exists(obj) && (obj.isSensor || obj.has("body")) && !isPaused(obj);
}
