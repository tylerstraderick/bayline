import { useState } from 'react';
import { guessJobCategory, JOB_CATEGORIES, JOB_CATEGORY_LABELS, type JobCategory } from '../../../shared/domain';
import { Field } from './common';

// The job category picker on booking and estimate forms. Until someone picks a category it follows the one the job
// type suggests (guessJobCategory), so "Front brake pads" arrives as Brakes without an extra step.

export function useJobCategory(jobType: string, saved: JobCategory | null = null) {
  const [chosen, setChosen] = useState<JobCategory | null>(saved);
  const suggestion = guessJobCategory(jobType);
  return {
    value: chosen ?? suggestion ?? ('' as const),
    suggested: chosen === null && suggestion !== null,
    choose: setChosen,
  };
}

export function JobCategoryField({ category, error }: { category: ReturnType<typeof useJobCategory>; error?: string }) {
  return (
    <Field label="Job category" error={error}>
      <select name="job_category" value={category.value} onChange={(event) => category.choose(event.target.value as JobCategory)} required>
        <option value="" disabled>
          Choose a category
        </option>
        {JOB_CATEGORIES.map((value) => (
          <option key={value} value={value}>
            {JOB_CATEGORY_LABELS[value]}
          </option>
        ))}
      </select>
      {category.suggested && <small className="hint">Suggested from the job type. Change it if it’s wrong.</small>}
    </Field>
  );
}

export const jobCategoryLabel = (category: JobCategory) => JOB_CATEGORY_LABELS[category];
