// ============================================================
// Shared Firestore data store — ONE listener per collection,
// shared across all pages.
// ============================================================

import {
  db, collection, query, orderBy, limit, onSnapshot
} from "./firebase-config.js";

// ---------- Predictions ----------
let predictionsCache = [];
let predictionsLoaded = false;
let predictionsStarted = false;
const predictionSubs = new Set();

function startPredictionsListener() {
  if (predictionsStarted) return;
  predictionsStarted = true;

  const q = query(
    collection(db, "predictions"),
    orderBy("kickoff", "asc"),
    limit(2000)
  );

  onSnapshot(q, snap => {
    predictionsCache = [];
    snap.forEach(d => predictionsCache.push({ id: d.id, ...d.data() }));
    predictionsLoaded = true;
    predictionSubs.forEach(fn => {
      try { fn(predictionsCache); } catch (e) { console.error("pred sub error", e); }
    });
  }, err => {
    console.error("Predictions listener error:", err.message);
  });
}

export function subscribePredictions(fn) {
  startPredictionsListener();
  predictionSubs.add(fn);
  if (predictionsLoaded) fn(predictionsCache);
  return () => predictionSubs.delete(fn);
}

export function getPredictions() {
  return predictionsCache;
}

// ---------- Results ----------
let resultsCache = [];
let resultsLoaded = false;
let resultsStarted = false;
const resultSubs = new Set();

function startResultsListener() {
  if (resultsStarted) return;
  resultsStarted = true;

  const q = query(
    collection(db, "results"),
    orderBy("kickoff", "desc"),
    limit(200)
  );

  onSnapshot(q, snap => {
    resultsCache = [];
    snap.forEach(d => resultsCache.push({ id: d.id, ...d.data() }));
    resultsLoaded = true;
    resultSubs.forEach(fn => {
      try { fn(resultsCache); } catch (e) { console.error("res sub error", e); }
    });
  }, err => {
    console.error("Results listener error:", err.message);
  });
}

export function subscribeResults(fn) {
  startResultsListener();
  resultSubs.add(fn);
  if (resultsLoaded) fn(resultsCache);
  return () => resultSubs.delete(fn);
}

export function getResults() {
  return resultsCache;
}

// ---------- Closing Odds ----------
let closingOddsCache = {};
let closingOddsLoaded = false;
let closingOddsStarted = false;
const closingOddsSubs = new Set();

function startClosingOddsListener() {
  if (closingOddsStarted) return;
  closingOddsStarted = true;

  const q = query(
    collection(db, "closingOdds"),
    orderBy("kickoff", "asc"),
    limit(200)
  );

  onSnapshot(q, snap => {
    closingOddsCache = {};
    snap.forEach(d => { closingOddsCache[d.id] = d.data(); });
    closingOddsLoaded = true;
    closingOddsSubs.forEach(fn => {
      try { fn(closingOddsCache); } catch (e) { console.error("odds sub error", e); }
    });
  }, err => {
    console.error("ClosingOdds listener error:", err.message);
  });
}

export function subscribeClosingOdds(fn) {
  startClosingOddsListener();
  closingOddsSubs.add(fn);
  if (closingOddsLoaded) fn(closingOddsCache);
  return () => closingOddsSubs.delete(fn);
}

export function getClosingOdds() {
  return closingOddsCache;
}

// ---------- Accuracy ----------
let accuracyCache = [];
let accuracyLoaded = false;
let accuracyStarted = false;
const accuracySubs = new Set();

function startAccuracyListener() {
  if (accuracyStarted) return;
  accuracyStarted = true;

  const q = query(
    collection(db, "accuracy"),
    orderBy("gradedAt", "desc"),
    limit(150)
  );

  onSnapshot(q, snap => {
    accuracyCache = [];
    snap.forEach(d => accuracyCache.push({ id: d.id, ...d.data() }));
    accuracyLoaded = true;
    accuracySubs.forEach(fn => {
      try { fn(accuracyCache); } catch (e) { console.error("acc sub error", e); }
    });
  }, err => {
    console.error("Accuracy listener error:", err.message);
  });
}

export function subscribeAccuracy(fn) {
  startAccuracyListener();
  accuracySubs.add(fn);
  if (accuracyLoaded) fn(accuracyCache);
  return () => accuracySubs.delete(fn);
}

export function getAccuracy() {
  return accuracyCache;
}