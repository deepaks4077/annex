import type { Topic } from '@alexagent/protocol';
import { MEMORY_RESERVED_TOPIC_NAMES } from '../config.ts';
import type { SqlDatabase } from '../runtime/sqlite.ts';

const DESCRIPTIONS: Record<keyof typeof MEMORY_RESERVED_TOPIC_NAMES, string> = {
  personal: 'Who the person is: name they go by, where they live, languages, life events',
  family: 'Partner, children, parents, friends and pets, and what matters about them',
  work: 'Job, employer, colleagues, ongoing work and how they like work done',
  home: 'Their home, household, routines, bills, appliances and local services',
  health: 'Health, diet, fitness and medical details they chose to share',
  money: 'Budgets, financial goals and preferences, never account numbers',
  interests: 'Hobbies, travel, books, food, sport and other interests',
  preferences: 'How they like answers and help: length, tone, units, formats, tools',
};

export function seedTopics(db: SqlDatabase): void {
  const insert = db.query(
    'INSERT INTO topics (id, name, description, sort, sensitive) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING',
  );
  db.transaction(() => {
    let sort = 0;
    for (const id of Object.keys(DESCRIPTIONS) as (keyof typeof DESCRIPTIONS)[]) {
      insert.run(
        id,
        MEMORY_RESERVED_TOPIC_NAMES[id],
        DESCRIPTIONS[id],
        sort++,
        id === 'health' || id === 'money' ? 1 : 0,
      );
    }
  }).immediate();
}

export function readTopics(db: SqlDatabase): Topic[] {
  return db
    .query<Omit<Topic, 'sensitive'> & { sensitive: number }, []>(
      'SELECT id, name, description, sort, sensitive FROM topics ORDER BY sort, id',
    )
    .all()
    .map((row) => ({ ...row, sensitive: row.sensitive === 1 }));
}
