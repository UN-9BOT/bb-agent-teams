/** The SDK's optional cron-parser is unused by these server-composition tests. */
export const CronExpressionParser = {
  parse(expression: string): never {
    throw new Error('Unexpected cron parsing in this test suite: ' + expression);
  },
};
