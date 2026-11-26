import mysql2 from "mysql2";
let con = mysql2.createConnection({
  host: "localhost",
  user: "root",
  password: "MYSQL112233"
});

export default con;