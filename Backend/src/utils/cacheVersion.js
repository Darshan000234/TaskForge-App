import { redis } from "../config/redis.js";

// When a version has never been incremented, treat it as version 0.
const getVersion = async (key) => {
  return (await redis.get(key)) ?? "0";
};

// INCR is an O(1) operation for these version keys.
// We intentionally do not expire version keys.
const incrementVersion = async (key) => {
  await redis.incr(key);
};

export const getOrgDataVersion = (orgId) =>
  getVersion(`cacheVersion:orgData:${orgId}`);

export const bumpOrgDataVersion = async (orgId) => {
  if (orgId == null) return;
  await incrementVersion(`cacheVersion:orgData:${orgId}`);
};

export const getProjectListVersion = (orgId) =>
  getVersion(`cacheVersion:projectList:${orgId}`);

export const bumpProjectListVersion = async (orgId) => {
  if (orgId == null) return;
  await incrementVersion(`cacheVersion:projectList:${orgId}`);
};

export const getProjectVersion = (projectId) =>
  getVersion(`cacheVersion:project:${projectId}`);

export const bumpProjectVersion = async (projectId) => {
  if (projectId == null) return;
  await incrementVersion(`cacheVersion:project:${projectId}`);
};