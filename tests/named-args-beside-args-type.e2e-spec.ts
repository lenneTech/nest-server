import { ApolloDriver, type ApolloDriverConfig } from '@nestjs/apollo';
import { Controller, Get, type INestApplication, Query as QueryParam } from '@nestjs/common';
import { Args, GraphQLModule, Query, Resolver } from '@nestjs/graphql';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { FilterArgs } from '../src/core/common/args/filter.args.js';
import { MapAndValidatePipe } from '../src/core/common/pipes/map-and-validate.pipe.js';
import { Any } from '../src/core/common/scalars/any.scalar.js';
import { JSON as JSONScalar } from '../src/core/common/scalars/json.scalar.js';

const answer = (args: FilterArgs, named: string) => JSON.stringify({ args, named });

@Resolver()
class NamedArgsResolver {
  @Query(() => String)
  namedFirst(@Args('named') named: string, @Args() args: FilterArgs) {
    return answer(args, named);
  }

  @Query(() => String)
  namedLast(@Args() args: FilterArgs, @Args('named') named: string) {
    return answer(args, named);
  }
}

@Controller('named')
class NamedQueryController {
  @Get('first')
  first(@QueryParam('named') named: string, @QueryParam() args: FilterArgs) {
    return answer(args, named);
  }

  @Get('last')
  last(@QueryParam() args: FilterArgs, @QueryParam('named') named: string) {
    return answer(args, named);
  }
}

/**
 * @regression   12.22.2 — MapAndValidatePipe stripped the ArgsType's unknown keys from the object all parameters share
 *   before NestJS had read the named one, so `@Args('x')` next to `@Args()` arrived undefined.
 * @seen-failing Strip without waiting — registered as mutation `strip-before-named-parameters-read` in
 *   tests/regression-mutations.json.
 */
describe('A named parameter beside a class-typed one', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [NamedQueryController],
      imports: [GraphQLModule.forRoot<ApolloDriverConfig>({ autoSchemaFile: true, driver: ApolloDriver })],
      providers: [Any, JSONScalar, NamedArgsResolver],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new MapAndValidatePipe());
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  it.each(['namedFirst', 'namedLast'])('GraphQL %s: both arrive, the class without the named key', async (query) => {
    const { body } = await request(app.getHttpServer())
      .post('/graphql')
      .send({ query: `{ ${query}(named: "v", limit: 2) }` });
    expect(body.errors).toBeUndefined();
    expect(JSON.parse(body.data[query])).toEqual({ args: { limit: 2 }, named: 'v' });
  });

  it.each(['first', 'last'])('REST %s: both arrive, the class without the named key', async (route) => {
    const { text } = await request(app.getHttpServer()).get(`/named/${route}?named=v`);
    expect(JSON.parse(text)).toEqual({ args: {}, named: 'v' });
  });
});
