const request = require('supertest');
const app = require('../service');
const { DB, Role } = require('../database/database.js');


test('list users unauthorized', async () => {
  const listUsersRes = await request(app).get('/api/user');
  expect(listUsersRes.status).toBe(401);
});

test('list users', async () => {
  const [user, userToken] = await registerAdmin(request(app));
  const pageSize = 10;
  let page = 0;
  let more = true;
  let listedUser;

  while (more && !listedUser) {
    const listUsersRes = await request(app)
      .get(`/api/user?page=${page}&limit=${pageSize}`)
      .set('Authorization', 'Bearer ' + userToken);

    expect(listUsersRes.status).toBe(200);
    expect(listUsersRes.body).toHaveProperty('users');
    expect(Array.isArray(listUsersRes.body.users)).toBe(true);
    expect(listUsersRes.body.users.length).toBeLessThanOrEqual(pageSize);
    expect(typeof listUsersRes.body.more).toBe('boolean');

    listedUser = listUsersRes.body.users.find((listedUser) => listedUser.id === user.id);
    more = listUsersRes.body.more;
    page += 1;
  }

  expect(listedUser).toMatchObject({
    name: user.name,
    email: user.email,
    roles: user.roles,
  });
});

async function registerAdmin(service) {
  const testUser = {
    name: 'pizza admin',
    email: `${randomName()}@test.com`,
    password: 'a',
  };
  await DB.addUser({ ...testUser, roles: [{ role: Role.Admin }] });
  const loginRes = await service.put('/api/auth').send({ email: testUser.email, password: testUser.password });
  return [loginRes.body.user, loginRes.body.token];
}

// eslint-disable-next-line no-unused-vars -- Kept for tests that register a diner.
async function registerUser(service) {
  const testUser = {
    name: 'pizza diner',
    email: `${randomName()}@test.com`,
    password: 'a',
  };
  const registerRes = await service.post('/api/auth').send(testUser);
  registerRes.body.user.password = testUser.password;

  return [registerRes.body.user, registerRes.body.token];
}

function randomName() {
  return Math.random().toString(36).substring(2, 12);
}
