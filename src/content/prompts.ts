import type {Channel,ContentPlan,ProductSnapshot} from './contracts.js';
import {compilePlan} from './compiler.js';
import {seedPlan} from './creative-plan.js';
/** Structural preview only; production requires human-approved grounded Meta copy. */
export function renderPlan(product:ProductSnapshot,channel:Channel):ContentPlan {return compilePlan(seedPlan(product,channel),product,channel,'preview');}
