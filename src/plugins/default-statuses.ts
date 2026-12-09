import { definePlugin } from '../plugin.js';

export function defaultStatuses() {
  return definePlugin({
    id: 'default-statuses',
    version: '1.0.0',
    dataVersion: 1,
    workflow: {
      initial: 'todo',
      states: ['todo', 'in-progress', 'done'],
      transitions: [
        ['todo', 'in-progress'],
        ['in-progress', 'done'],
        ['in-progress', 'todo'],
        ['done', 'todo'],
      ],
    },
  });
}

export default defaultStatuses;
