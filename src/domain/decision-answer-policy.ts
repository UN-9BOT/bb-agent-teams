export type DecisionAnswerAction = 'continue' | 'stop';

export interface DecisionAnswerPolicy {
  action: DecisionAnswerAction;
  selectedOption?: string;
}

function normalizedDecisionText(value: string): string {
  return value.trim().toLowerCase();
}

export function isDecisionOptionSelected(option: string, answer: string): boolean {
  const normalizedOption = normalizedDecisionText(option);
  return normalizedOption !== '' && normalizedOption === normalizedDecisionText(answer);
}

export function resolveDecisionAnswer(options: readonly string[], answer: string): DecisionAnswerPolicy {
  const selectedOption = options.find(option => isDecisionOptionSelected(option, answer));
  const action = selectedOption !== undefined && isStopOption(selectedOption) ? 'stop' : 'continue';
  return selectedOption === undefined ? { action } : { action, selectedOption };
}

function isStopOption(option: string): boolean {
  return /^(stop|stop this review chain|stop chain|decline|reject|abandon|остановить|отказаться|прекратить цепочку|отклонить)$/iu.test(option.trim());
}
